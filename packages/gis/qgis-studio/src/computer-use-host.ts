/** Studio-owned single-use approval registry. Only an authenticated Gateway request can dispatch an action. */
import { createHash, randomBytes } from 'node:crypto'
import {
  computerUseApproval, computerUseCommand, computerUseLease,
  type ComputerUseApproval, type ComputerUseAudit, type ComputerUseCommand, type ComputerUseLease,
  type ComputerUsePending, type ComputerUseResult, type ComputerUseTarget,
} from './computer-use-protocol.ts'
import type { QgisStudio } from './index.ts'
import type { LeaseKey, ProjectLease } from './project.ts'
import { StudioError } from './protocol.ts'
import type { DesktopInvocation } from './tool.ts'

/** Host executor invoked synchronously after consumption. Recheck before delayed input and honor cancellation. */
export interface ComputerUseExecution {
  readonly desktop: LeaseKey
  readonly leaseGeneration: number
  readonly target: Readonly<ComputerUseTarget>
  readonly signal: AbortSignal
  /** Throw if the owner, lease, frame or target is no longer current. */
  check(): void
}

/** One isolated input operation. Rejection leaves the outcome unknown and stops the desktop. */
export type ComputerUseExecutor = (execution: ComputerUseExecution) => Promise<void>

// Single-use decisions expire even when the page stops polling.
const approvalLifetimeMs = 30000

interface Pending {
  claims: ComputerUseApproval
  target: ComputerUseTarget
  timer: NodeJS.Timeout
}

interface Controller {
  lease: ComputerUseLease
  lifetime: AbortController
  detach(): void
  pending?: Pending
}

interface State {
  project?: ProjectLease
  revokedGeneration: number
  stoppedThrough: number
  audit: ComputerUseAudit[]
  controller?: Controller
  executing: boolean
}

function targetDigest(target: ComputerUseTarget) {
  // Strict parsing fixes field order and excludes extra executor arguments.
  return createHash('sha256').update(JSON.stringify(target)).digest('hex')
}

function pendingView({ claims, target }: Pending): ComputerUsePending {
  const { nonce, expiresAt, frameDigest, targetSpecDigest } = claims
  const preview = target.actionCategory === 'type'
    ? { actionCategory: target.actionCategory, length: target.text.length } : { ...target }
  return { nonce, expiresAt, frameDigest, targetSpecDigest, preview }
}

function record(state: State, event: ComputerUseAudit['event'], actionCategory: ComputerUseAudit['actionCategory'] = null) {
  state.audit.push({ timestamp: Date.now(), event, actionCategory, leaseGeneration: state.controller?.lease.leaseGeneration ?? null })
  if (state.audit.length > 256) state.audit.shift()
}

function consume(controller: Controller) {
  const pending = controller.pending
  delete controller.pending
  clearTimeout(pending?.timer)
}

function revoke(state: State, event: 'released' | 'revoked' | 'stopped') {
  const controller = state.controller
  if (!controller && event !== 'stopped') return
  record(state, event)
  if (!controller) return
  state.revokedGeneration = controller.lease.leaseGeneration
  delete state.controller
  consume(controller)
  controller.detach()
  controller.lifetime.abort()
}

function sameDesktop(lease: ComputerUseLease, key: LeaseKey) {
  return lease.sessionId === key.sessionId && lease.projectId === key.projectId && lease.desktopGeneration === key.leaseGeneration
}

type Method = ComputerUseCommand['method']
type SessionId = Parameters<QgisStudio['desktop']['origin']>[0]

/** One controller and at most one pending or executing action per Session desktop. */
export class ComputerUseHost {
  private readonly states = new Map<string, State>()
  private generation = 0
  private executor?: ComputerUseExecutor

  /** @param studio - Owner of the project generations, desktop processes and authenticated frame relay. */
  constructor(private readonly studio: QgisStudio) {
    studio.onLeaseChange((key) => {
      const state = this.stateFor(key)
      if (key.mode !== 'mode_a' || (state.controller && !sameDesktop(state.controller.lease, key))) revoke(state, 'revoked')
      if (key.mode === 'closed') {
        // Project.close notifies before pending publication settles. Keep the fences through teardown.
        const { revokedGeneration, stoppedThrough } = state
        if (revokedGeneration || stoppedThrough) {
          this.states.set(key.sessionId, { revokedGeneration, stoppedThrough, audit: [], executing: false })
        } else {
          this.states.delete(key.sessionId)
        }
      }
    })
  }

  // Synchronous project transitions identify the desktop we may stop even after lock loss.
  // Only a freshly checked lease can authorize input.
  private stateFor(project: ProjectLease): State {
    const state: State = this.states.get(project.sessionId) ?? { revokedGeneration: 0, stoppedThrough: 0, audit: [], executing: false }
    state.project = project
    this.states.set(project.sessionId, state)
    return state
  }

  /** Bind the trusted isolated executor. No action runs while it is absent.
   * @param executor - Host implementation for one verified action.
   * @returns Disposer revoking controllers before the executor is replaced.
   */
  registerExecutor(executor: ComputerUseExecutor): () => void {
    if (this.executor) throw new StudioError('BUSY')
    this.executor = executor
    return () => {
      if (this.executor !== executor) return
      delete this.executor
      for (const state of this.states.values()) revoke(state, 'revoked')
    }
  }

  /** Read synchronous revocation state, including during a pending publish.
   * @param key - Project generation captured before asynchronous work.
   * @returns Highest revoked control generation and whether Emergency Stop covers the desktop.
   */
  fence(key: LeaseKey): { revokedGeneration: number; emergencyStopped: boolean } {
    const state = this.states.get(key.sessionId)
    return { revokedGeneration: state?.revokedGeneration ?? 0,
      emergencyStopped: !!state && key.leaseGeneration <= state.stoppedThrough }
  }

  /** Refuse to start, reconnect or publish a stopped desktop.
   * @param key - Original project generation.
   * @throws StudioError when Emergency Stop has revoked this generation.
   */
  checkDesktop(key: LeaseKey): void {
    if (this.fence(key).emergencyStopped) throw new StudioError('STALE_LEASE')
  }

  /** Block handover publication while an input operation can still change the private copy.
   * @param key - Desktop being committed.
   * @throws StudioError if execution is pending or the desktop has been stopped.
   */
  checkPublish(key: LeaseKey): void {
    this.checkDesktop(key)
    if (this.states.get(key.sessionId)?.executing) throw new StudioError('BUSY')
  }

  private matchesFrame(key: LeaseKey, frameDigest: string, target: ComputerUseTarget) {
    const frame = this.studio.modeA.gateway.getLatestFrame(key)
    return frame?.frameDigest === frameDigest
      && (target.actionCategory !== 'click' || (target.x < frame.width && target.y < frame.height))
  }

  private async stop(state: State, key: LeaseKey) {
    if (!state.controller && key.leaseGeneration > state.stoppedThrough) state.revokedGeneration = ++this.generation
    state.stoppedThrough = Math.max(state.stoppedThrough, key.leaseGeneration)
    revoke(state, 'stopped')
    await this.studio.modeA.stop(key.sessionId)
  }

  /** Authenticate, validate and serialize a controller request. A rejected or failed execution cannot be replayed.
   * @param sessionId - Session resolved by the Gateway.
   * @param root - Resolved workspace.
   * @param invocation - Host invocation identifying the original caller.
   * @param method - Receiving RPC method.
   * @param request - Untrusted JSON body.
   * @param signal - Gateway cancellation signal.
   * @returns Controller-relative status, redacted audit entries on request, or a path-free refusal.
   */
  async dispatch(sessionId: SessionId, root: string, invocation: DesktopInvocation | undefined, method: Method,
    request: unknown, signal: AbortSignal): Promise<ComputerUseResult> {
    const origin = this.studio.desktop.origin(sessionId, root, invocation, method, signal)
    if (!origin) return { ok: false, code: 'DENIED' }
    const parsed = computerUseCommand.safeParse({ method, request })
    if (!parsed.success) return { ok: false, code: 'INVALID_INPUT' }
    try {
      this.studio.current(sessionId, root)
      const project = method === 'emergencyStop' ? this.states.get(sessionId)?.project : this.studio.lease(sessionId)
      if (!project) return { ok: false, code: 'STALE_LEASE' }
      const state = this.stateFor(project)
      const live = () => this.states.get(sessionId) === state
        && this.studio.desktop.origin(sessionId, root, invocation, method, signal)?.agent === origin.agent
      return await this.run(state, project, parsed.data, origin.peer, signal, live)
    } catch (error) {
      if (error instanceof StudioError && error.code === 'STALE_LEASE') return { ok: false, code: 'STALE_LEASE' }
      return { ok: false, code: 'UNAVAILABLE' }
    }
  }

  private async run(state: State, project: ProjectLease, command: ComputerUseCommand, peer: DesktopInvocation['peer'],
    signal: AbortSignal, live: () => boolean): Promise<ComputerUseResult> {
    const { sessionId, projectId, leaseGeneration: desktopGeneration } = project
    const key = Object.freeze({ sessionId, projectId, leaseGeneration: desktopGeneration })
    const ownerId = peer.id
    const controllerInstanceId = 'controllerInstanceId' in command.request ? command.request.controllerInstanceId : undefined
    const owned = () => {
      const holder = state.controller
      return holder && holder.lease.ownerId === ownerId && holder.lease.controllerInstanceId === controllerInstanceId
        && sameDesktop(holder.lease, key) ? holder : undefined
    }
    const status = (): ComputerUseResult => {
      if (!live()) return { ok: false, code: 'DENIED' }
      const holder = owned()
      return { ok: true, status: {
        desktop: project.mode === 'mode_a' || project.mode === 'committing' ? { projectId, desktopGeneration } : null,
        held: !!state.controller, leaseGeneration: holder?.lease.leaseGeneration ?? null,
        ...this.fence(key), executing: state.executing, pending: holder?.pending ? pendingView(holder.pending) : null,
      }, ...(command.method === 'getAuditLog' ? { entries: state.audit.map(entry => ({ ...entry })) } : {}) }
    }
    if (command.method === 'getLeaseStatus' || command.method === 'getAuditLog') return status()
    if (command.method === 'emergencyStop' || command.method === 'acquireLease') {
      if (command.request.projectId !== projectId || command.request.desktopGeneration !== desktopGeneration) {
        return { ok: false, code: 'STALE_LEASE' }
      }
    }
    if (command.method === 'emergencyStop') {
      if (project.mode !== 'mode_a' && project.mode !== 'committing') return { ok: false, code: 'STALE_LEASE' }
      try { await this.stop(state, key) } catch (_error) { return { ok: false, code: 'OUTCOME_UNKNOWN' } }
      return status()
    }
    if (this.fence(key).emergencyStopped) return { ok: false, code: 'EMERGENCY_STOPPED' }
    if (project.mode !== 'mode_a') return { ok: false, code: 'STALE_LEASE' }
    if (state.executing) return { ok: false, code: 'BUSY' }
    if (command.method === 'acquireLease') {
      if (state.controller) return { ok: false, code: 'BUSY' }
      const lease = computerUseLease.parse({ ownerId, sessionId, ...command.request, leaseGeneration: ++this.generation })
      const lost = () => { revoke(state, 'revoked') }
      state.controller = { lease, lifetime: new AbortController(), detach: () => { peer.signal.removeEventListener('abort', lost) } }
      peer.signal.addEventListener('abort', lost, { once: true })
      record(state, 'acquired')
      return status()
    }
    const holder = owned()
    if (!holder || holder.lease.leaseGeneration !== command.request.leaseGeneration) return { ok: false, code: 'STALE_LEASE' }
    if (command.method === 'releaseLease') {
      revoke(state, 'released')
      return status()
    }
    if (command.method === 'proposeAction') {
      if (holder.pending) return { ok: false, code: 'BUSY' }
      const { frameDigest, target } = command.request
      if (!this.matchesFrame(key, frameDigest, target)) return { ok: false, code: 'STALE_FRAME' }
      const claims = computerUseApproval.parse({ ...holder.lease, frameDigest, actionCategory: target.actionCategory,
        targetSpecDigest: targetDigest(target), nonce: randomBytes(32).toString('hex'), expiresAt: Date.now() + approvalLifetimeMs })
      const timer = setTimeout(() => {
        if (holder.pending?.claims !== claims) return
        consume(holder)
        record(state, 'expired', claims.actionCategory)
      }, approvalLifetimeMs).unref()
      holder.pending = { claims, target: Object.freeze(target), timer }
      record(state, 'proposed', claims.actionCategory)
      return status()
    }

    if (holder.pending?.claims.nonce !== command.request.nonce) return { ok: false, code: 'INVALID_APPROVAL' }
    // No await between matching, consuming and handing the checked target to the executor.
    const { claims, target } = holder.pending
    consume(holder)
    const { actionCategory, leaseGeneration } = claims
    if (Date.now() >= claims.expiresAt) {
      record(state, 'expired', actionCategory)
      return { ok: false, code: 'INVALID_APPROVAL' }
    }
    if (command.method === 'rejectAction') {
      record(state, 'rejected', actionCategory)
      return status()
    }
    const execution = new AbortController()
    const lifetime = AbortSignal.any([signal, peer.signal, holder.lifetime.signal, execution.signal])
    const valid = () => live() && !lifetime.aborted && owned() === holder && sameDesktop(claims, key)
      && claims.ownerId === ownerId && claims.controllerInstanceId === controllerInstanceId
      && holder.lease.leaseGeneration === leaseGeneration && leaseGeneration > state.revokedGeneration
      && !this.fence(key).emergencyStopped && target.actionCategory === actionCategory
      && targetDigest(target) === claims.targetSpecDigest && this.matchesFrame(key, claims.frameDigest, target)
      && Date.now() < claims.expiresAt
    if (!valid()) {
      record(state, 'stale', actionCategory)
      return { ok: false, code: 'STALE_FRAME' }
    }
    if (!this.executor) {
      record(state, 'unavailable', actionCategory)
      return { ok: false, code: 'EXECUTOR_UNAVAILABLE' }
    }
    state.executing = true
    record(state, 'executing', actionCategory)
    try {
      await this.executor({ desktop: key, target, signal: lifetime, leaseGeneration,
        check: () => { if (!valid()) throw new StudioError('STALE_LEASE') } })
      lifetime.throwIfAborted()
      record(state, 'executed', actionCategory)
    } catch (_error) {
      record(state, 'unknown', actionCategory)
      if (this.states.get(sessionId) === state && !this.fence(key).emergencyStopped) {
        try {
          if (state.project && sameDesktop(claims, state.project)) await this.stop(state, key)
          else state.stoppedThrough = Math.max(state.stoppedThrough, desktopGeneration)
        } catch (_cleanupError) {
          // The synchronous fence remains set even when the launcher cannot confirm shutdown.
          console.error('QGIS Studio could not confirm desktop shutdown. Inspect the isolated process before recovery.')
        }
      }
      return { ok: false, code: 'OUTCOME_UNKNOWN' }
    } finally {
      execution.abort()
      state.executing = false
    }
    return status()
  }
}
