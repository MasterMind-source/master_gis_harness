/** Host-only binding for developer workbenches. Approval decisions never cross tool calls. */
import { createPublicKey } from 'node:crypto'
import { realpathSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { z } from 'zod'
import { parseAuthoring, stageCandidate } from './authoring-candidate.ts'
import { devAuthority } from './dev-extension-storage.ts'
import { extensionAuthoringSchema } from './extension-authoring-schema.ts'
import { projectTrialDiagnostics } from './extension-diagnostics.ts'
import { confirmAndMountExtension } from './extension-install.ts'
import { extensionId, inspectExtensionPayload, sha256Text } from './extension-manifest.ts'
import { runExtensionTrial, verifyTrialReceipt } from './extension-trial.ts'
import { digest, receipt, ReleaseError } from './integrity.ts'
import { withStage } from './snapshot-fs.ts'
import { ExtensionSnapshotStore, type ExtensionInventoryEntry } from './snapshot-store.ts'

const active = { extension_id: extensionId, expectedSnapshotId: sha256Text }
const management = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('status'), extension_id: extensionId }),
  z.strictObject({ action: z.literal('setEnabled'), ...active, enabled: z.boolean() }),
  z.strictObject({ action: z.literal('rollback'), ...active, snapshotId: sha256Text.optional() }),
  z.strictObject({ action: z.literal('revoke'), ...active }),
  z.strictObject({ action: z.literal('uninstall'), ...active }),
])
const manageSchema = {
  description: 'Inspect a local extension with status. For each change supply its current snapshot_id as expectedSnapshotId '
    + 'and wait for approval. setEnabled requires enabled. rollback restores the previous snapshot or a history snapshotId. '
    + 'revoke permanently blocks the current snapshot. uninstall removes the selection and keeps the snapshots for audit. '
    + 'Stop and inspect status on an unknown publication outcome.',
  parameters: {
    type: 'object', additionalProperties: false, required: ['action', 'extension_id'],
    properties: {
      action: { type: 'string', enum: ['status', 'setEnabled', 'rollback', 'revoke', 'uninstall'] },
      extension_id: { type: 'string' }, expectedSnapshotId: { type: 'string' },
      enabled: { type: 'boolean' }, snapshotId: { type: 'string' },
    },
  },
} satisfies Pick<ToolDefinition, 'description' | 'parameters'>

const output: ToolDefinition['output'] = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

interface Turn {
  id: number
  calls: Set<string>
  repair?: { extension: string; kind: string } | 'stop'
}
interface Workbench {
  authority: NonNullable<ReturnType<typeof devAuthority>>
  host: Context
  scope: Context
  busy: Set<string>
  turns: WeakMap<Agent, Turn>
}
type Request = ReturnType<typeof parseAuthoring> | z.output<typeof management>

class Refusal extends Error {
  constructor(
    readonly reason: 'REPLAY' | 'REPAIR_EXHAUSTED' | 'APPROVAL_REJECTED' | 'CANCELLED' | 'CLEANUP_FAILED',
    readonly denial?: { reason: 'policy-never'; guidance: { zh: string; en: string } },
  ) {
    super(reason)
  }
}

/** @param host - Developer plugin lifetime and authenticated Agent registry.
 * @param config - Launcher-supplied grant and pinned local storage.
 * @returns The trusted Host inventory reader when a developer grant is configured.
 */
export function provideExtensionAuthoring(host: Context, config: unknown):
((agent: Agent) => Promise<readonly ExtensionInventoryEntry[]>) | undefined {
  const authority = devAuthority(config)
  if (!authority) return
  const busy = new Set<string>()
  const turns = new WeakMap<Agent, Turn>()
  const lifetime = new AbortController()
  const running = new Set<Promise<unknown>>()
  host.effect(() => async () => {
    lifetime.abort()
    await Promise.allSettled(running)
  })
  host.provide('gisExtensionAuthoring', {
    bindWorkbench(scope: Context) {
      const workbench = { authority, host, scope, busy, turns }
      const binding = new AbortController()
      const pending = new Set<Promise<unknown>>()
      const removals: (() => void)[] = []
      const register = (name: string, schema: Pick<ToolDefinition, 'description' | 'parameters'>) => {
        const tool: ToolDefinition = {
          ...schema, name, output, timeoutMs: authority.authoringTimeoutMs,
          async execute(args, exec) {
            const timeout = AbortSignal.timeout(authority.authoringTimeoutMs)
            const signal = AbortSignal.any([exec.signal, lifetime.signal, binding.signal, timeout])
            const task = executeCall(workbench, tool, args, exec, signal, timeout)
            pending.add(task)
            running.add(task)
            try { return await task } finally {
              pending.delete(task)
              running.delete(task)
            }
          },
        }
        removals.push(scope.tools.register(tool))
      }
      async function dispose() {
        binding.abort()
        for (const remove of removals.splice(0)) remove()
        await Promise.allSettled(pending)
      }
      try {
        register('gis_extension_author', extensionAuthoringSchema)
        register('gis_extension_manage', manageSchema)
      } catch (error) {
        void dispose()
        throw error
      }
      return dispose
    },
  })
  return async (agent) => {
    const { session } = agent
    const cwd = session.header.cwd
    if (!cwd) throw new ReleaseError('APPROVAL_REQUIRED')
    const authorize = () => {
      lifetime.signal.throwIfAborted()
      authority.authorize(cwd)
      if (host.agents.get(session.id) !== agent || agent.session !== session || session.header.cwd !== cwd
        || realpathSync(cwd) !== cwd) throw new ReleaseError('APPROVAL_REQUIRED')
    }
    authorize()
    const key = await authority.check(cwd)
    const pem = createPublicKey(key).export({ type: 'spki', format: 'pem' }).toString()
    const rows = await new ExtensionSnapshotStore(authority.settings.extensions.storeRoot, pem).readInventory()
    authorize()
    return rows
  }
}

function beginCall({ host, scope, turns, authority }: Workbench, tool: ToolDefinition,
  exec: ToolRunContext, signal: AbortSignal) {
  const { agent, callId } = exec
  const session = agent?.session
  const cwd = session?.header.cwd
  if (!agent || !session || !cwd || !callId || host.agents.get(agent.id) !== agent) throw new ReleaseError('APPROVAL_REQUIRED')
  const sessionId = session.id
  const turnId = host.agents.turnBoundaryOf(session).openTurnStartSeq
  if (turnId === null) throw new ReleaseError('APPROVAL_REQUIRED')
  const authorize = () => {
    signal.throwIfAborted()
    authority.authorize(cwd)
    const policy = scope.get('sandboxPolicy')?.resolve({ session })
    if (host.agents.get(sessionId) !== agent || agent.id !== sessionId || agent.session !== session
      || session.id !== sessionId || session.header.cwd !== cwd || realpathSync(cwd) !== cwd
      || policy?.workspaceRoot !== cwd || policy.mode === 'read-only'
      || host.agents.turnBoundaryOf(session).openTurnStartSeq !== turnId || exec.callId !== callId
      || scope.tools.get(tool.name, agent) !== tool) throw new ReleaseError('APPROVAL_REQUIRED')
  }
  let turn = turns.get(agent)
  if (!turn || turn.id !== turnId) {
    turn = { id: turnId, calls: new Set() }
    turns.set(agent, turn)
  }
  return { agent, session, sessionId, turnId, callId, cwd, turn, authorize }
}

async function executeCall(workbench: Workbench, tool: ToolDefinition, args: unknown, exec: ToolRunContext,
  signal: AbortSignal, timeout: AbortSignal) {
  const { authority, host, busy } = workbench
  let action = tool.name === 'gis_extension_author' ? 'author' : 'manage'
  const publication: { snapshotId?: string; mounted: boolean; cleanupFailed?: true } = { mounted: false }
  let locked: string | undefined
  let activeTurn: Turn | undefined
  try {
    const { agent, session, sessionId, turnId, callId, cwd, turn, authorize } = beginCall(workbench, tool, exec, signal)
    activeTurn = turn
    authorize()
    if (turn.calls.has(callId)) throw new Refusal('REPLAY')
    turn.calls.add(callId)
    if (action === 'author' && turn.repair === 'stop') throw new Refusal('REPAIR_EXHAUSTED')
    const request: Request = action === 'author' ? parseAuthoring(args) : management.parse(args)
    const id = request.extension_id
    if ('action' in request) action = request.action
    if (busy.has(id)) throw new ReleaseError('ACTIVE_BUSY')
    busy.add(id)
    locked = id
    const repair = turn.repair
    if ('candidate' in request && repair) {
      if (repair === 'stop' || repair.extension !== id || repair.kind !== request.candidate.kind)
        throw new Refusal('REPAIR_EXHAUSTED')
      turn.repair = 'stop'
    }
    const { settings, approvedBy } = authority
    const { store, revocations, publicKey } = await authority.open(cwd)
    const approval = host.get('approval')
    if (action !== 'status' && !approval) throw new ReleaseError('APPROVAL_REQUIRED')
    let approved = false
    const recheck = async () => {
      const key = await authority.check(cwd)
      store.refreshRevocations()
      authorize()
      if (approved && (!host.get('approval') || approval?.overrideOf(session) === 'never'))
        throw new ReleaseError('APPROVAL_REQUIRED')
      return key
    }
    const check = async () => { await recheck() }
    await check()
    const { extensions } = await store.readActive()
    const current = Object.hasOwn(extensions, id) ? extensions[id] : undefined
    const expectedSnapshotId = current?.snapshot_id ?? null
    const approve = async (target: object) => {
      authorize()
      if (!approval) throw new ReleaseError('APPROVAL_REQUIRED')
      const binding = digest({ approvedBy, sessionId, turnId, callId, action, id, expectedSnapshotId, target,
        keyFingerprint: publicKey.fingerprint })
      const details = JSON.stringify({ expectedSnapshotId, ...target, binding })
      const operation = action === 'author' ? 'sign and enable' : action
      const reason = 'GIS extension ' + action + ' ' + id + ' — approve ' + operation + '? ' + details
      const displayReason = {
        en: reason, zh: '是否批准 GIS 扩展 ' + id + ' 的' + (action === 'author' ? '签名并启用' : action) + '操作？' + details,
      }
      const question = { agent, callId, toolName: tool.name, reason, displayReason, signal }
      const { outcome, denial } = 'requestDetailed' in approval && typeof approval.requestDetailed === 'function'
        ? await approval.requestDetailed(question)
        : { outcome: await approval.request(question), denial: undefined }
      authorize()
      if (outcome === 'cancelled') throw new Refusal('CANCELLED')
      if (outcome === 'rejected') throw new Refusal('APPROVAL_REJECTED', denial)
      if (outcome !== 'allowed-once') throw new ReleaseError('APPROVAL_REQUIRED')
      approved = true
      return binding
    }

    if ('action' in request) {
      if (!current) throw new ReleaseError('ACTIVE_NOT_FOUND')
      const audit = await store.inspectSnapshot(current.snapshot_id, { mode: 'historical-audit' })
      if (audit.extensionId !== id) throw new ReleaseError('INVALID_ACTIVE')
      authorize()
      if (request.action === 'status') return receipt(action, {
        extension_id: id, version: audit.version, ...current, manifest_sha256: audit.manifestSha256, revoked: audit.revoked,
      })
      if (request.expectedSnapshotId !== current.snapshot_id) throw new ReleaseError('INVALID_ACTIVE')
      if (audit.revoked && (request.action === 'revoke' || (request.action === 'setEnabled' && request.enabled)))
        throw new ReleaseError('REVOKED')
      const guard = { expectedSnapshotId: request.expectedSnapshotId, recheck: check }
      switch (request.action) {
        case 'setEnabled': {
          await approve({ enabled: request.enabled })
          const selection = await store.setEnabled(id, request.enabled, guard)
          return receipt(action, { extension_id: id, ...selection })
        }
        case 'rollback': {
          const snapshotId = request.snapshotId ?? current.previous_snapshot_ids[0]
          if (!snapshotId || !current.previous_snapshot_ids.includes(snapshotId)) throw new ReleaseError('ROLLBACK_UNAVAILABLE')
          await approve({ snapshotId })
          const selection = await store.rollback(id, snapshotId, guard)
          return receipt(action, { extension_id: id, ...selection })
        }
        case 'revoke': {
          await approve({ irreversible: true })
          const checkpoint = await store.revoke(id, request.expectedSnapshotId, await recheck(), check)
          return receipt(action, { extension_id: id, snapshot_id: current.snapshot_id, revoked: true, sequence: checkpoint.sequence })
        }
        case 'uninstall': {
          await approve({ removesSelection: true })
          await store.uninstall(id, request.expectedSnapshotId, check)
          return receipt(action, { extension_id: id, snapshot_id: current.snapshot_id, installed: false })
        }
      }
    }

    const staged = await withStage(settings.root, async (source) => {
      signal.throwIfAborted()
      const candidate = await stageCandidate(request, source, cwd, signal)
      const { descriptor } = candidate
      const trial = await runExtensionTrial(candidate)
      const diagnostics = projectTrialDiagnostics(trial)
      if (!diagnostics.passed) {
        if (diagnostics.selfRepair === 'once') await check()
        else if (diagnostics.error.phase !== 'cleanup') authorize()
        const selfRepair = turn.repair ? 'stop' : diagnostics.selfRepair
        return { result: receipt(action, { extension_id: id, ...diagnostics, selfRepair }, false), canRepair: selfRepair === 'once' }
      }
      const verify = async () => {
        signal.throwIfAborted()
        const { payload_sha256 } = await inspectExtensionPayload(source)
        if (!verifyTrialReceipt(trial, descriptor, payload_sha256)) throw new ReleaseError('AUDIT_REQUIRED')
        await check()
      }
      await verify()
      const binding = await approve({ kind: request.candidate.kind, version: request.version, candidateDigest: trial.trial_digest,
        descriptor_sha256: trial.descriptor_sha256, payload_sha256: trial.payload_sha256, keyFingerprint: publicKey.fingerprint })
      await verify()
      const installed = await confirmAndMountExtension({
        source, descriptor, trial, approval: { confirmed: true, approvedBy, approvalNote: binding },
        storeRoot: settings.extensions.storeRoot, keyDirectory: settings.keyDirectory,
        trust: { publicKey, revocations }, expectedSnapshotId, recheck: verify,
        onPublished(snapshotId) { publication.snapshotId = snapshotId },
      })
      publication.mounted = true
      const result = receipt(action, { extension_id: id, publication: 'published', ...installed.selection,
        manifest_sha256: digest(installed.snapshot.manifest) })
      return { result, canRepair: false }
    }, () => {
      publication.cleanupFailed = true
      return new Refusal('CLEANUP_FAILED')
    })
    if (!staged.result.success) turn.repair = staged.canRepair && !turn.repair ? { extension: id, kind: request.candidate.kind } : 'stop'
    return staged.result
  } catch (error) {
    const code = refusalCode(error, signal, timeout)
    if (action === 'author' && activeTurn && code !== 'ACTIVE_BUSY' && code !== 'REPLAY') activeTurn.repair = 'stop'
    const { snapshotId, mounted, cleanupFailed } = publication
    const status = code === 'PUBLICATION_UNKNOWN' ? code : mounted ? 'published' : snapshotId ? 'inactive' : undefined
    return receipt(action, { code, selfRepair: 'stop', ...(status && { publication: status }),
      ...(error instanceof Refusal && error.denial && { denial: error.denial }),
      ...(cleanupFailed && code === 'PUBLICATION_UNKNOWN' && { cleanupFailed }),
      ...(snapshotId && { snapshot_id: snapshotId }) }, false)
  } finally {
    if (locked) busy.delete(locked)
  }
}

function refusalCode(error: unknown, signal: AbortSignal, timeout: AbortSignal) {
  if (error instanceof Refusal) return error.reason
  if (error instanceof ReleaseError && error.code === 'PUBLICATION_UNKNOWN') return error.code
  if (signal.aborted) return timeout.aborted && signal.reason === timeout.reason ? 'TIMEOUT' : 'CANCELLED'
  if (error instanceof ReleaseError) return error.code
  return error instanceof z.ZodError ? 'INVALID_MANIFEST' : 'HOST_UNAVAILABLE'
}
