/** Authenticated native Gateway namespace for bounded Host-local file thumbnails. */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { isAbsolute, resolve } from 'node:path'
import type { input } from 'zod'
import { selectionPolicySchema } from './click-back.ts'
import { selectionReader } from './selection.ts'
import { selectionFailure } from './selection-errors.ts'
import type {
  ComputerUseAcquire, ComputerUseController, ComputerUseDecision, ComputerUseDesktop,
  ComputerUseGuard, ComputerUseProposal, ComputerUseResult,
} from './types.ts'
import type { QgisDesktopResult, QgisFrameResult, QgisPixel,
  SelectionDetailReference, SelectionIntent, SelectionResult } from './types.ts'
import type {
  QgisFrameKey, QgisInteraction, QgisInteractionResult,
} from './qgis-interaction.ts'
import type { QgisProjectRequest, QgisProjectResult } from './qgis-project.ts'
import { desktopAccess, editableFrame, projectError, runStudioProject, studioProjectMaxBytes, type Studio } from './qgis-project-host.ts'
import { readPreview, withPreviewFile } from './preview.ts'
import { previewRunner } from './runner.ts'
import { SnapshotCache } from './snapshots.ts'
import { readDataset } from './progressive.ts'
import { recordedSource } from './preview-source.ts'
import type { DatasetPreviewRequest, DatasetPreviewResult, PreviewResult, PreviewSource, ViewerDeliveryResult } from './types.ts'
export type * from './types.ts'
export { qgisClickBack, selectionPolicySchema } from './click-back.ts'

/** Deployment limits for selection detail and its serialized preview. */
export type SelectionPolicy = NonNullable<input<typeof selectionPolicySchema>>

const selectionPolicyConfig = z.transform(z.any<SelectionPolicy>(), policy => selectionPolicySchema.parse(policy), true)

const studioLayerActions = new Set(['set_layer_style', 'set_layer_filter', 'query_attributes', 'select_features'])

function isStudioOwner(peer: { readonly principal: { readonly kind: string } }): boolean {
  return peer.principal.kind === 'owner'
}

interface ViewerAgent {
  id: string
  ctx?: Context
  session?: { id: string; header: { cwd?: string } }
}
interface ViewerDelivery {
  deliver(sessionId: string, workspaceRoot: string, artifactRef: string, expectedSha256: string,
    signal: AbortSignal): Promise<ViewerDeliveryResult>
}

/** Explicit deployment choices; no engine selection or analysis ownership. */
export interface Config {
  /** Python executable for the configured worker. */
  python: string
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Bounds verified vector details and the serialized selection preview. */
  selectionPolicy?: SelectionPolicy
}
/** The GIS context bridge accounts for complete selection messages, including their JSON framing. */
export interface GisSelectionBudget {
  /** Check the pending selections against the configured turn limit.
   * @param snapshots - Verified JSON snapshots for one message.
   * @param used - Bytes already admitted in the same turn, or zero for a single preview.
   * @returns Whether the entire message fits.
   */
  fits(snapshots: readonly string[], used: number): boolean
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Authenticated static preview service. */
    gisDataPreview: GisDataPreview
    /** Direct owner control and approvals for isolated Studio desktops. */
    gisComputerUse: GisComputerUse
    gisSelectionBudget: GisSelectionBudget
  }
}
/** Session previews and owner-only Studio desktop requests. File reads require deployment and Session access. */
export class GisDataPreview extends TypertRemoteService {
  static inject = ['workspaceFiles', 'typert']
  static Config: z<Config> = z.object({
    python: z.string().required(), workspaceRoot: z.string().required(), selectionPolicy: selectionPolicyConfig,
  })
  /** Validated deployment limits shared with cartography exports that apply Studio selections. */
  readonly selectionPolicy: Readonly<ReturnType<typeof selectionPolicySchema.parse>>
  private readonly cache = new SnapshotCache()
  private readonly lanes = new Map<string, AbortController>()
  private readonly waiters = new Set<() => void>()
  private active = 0

  private async bounded<T extends PreviewResult | DatasetPreviewResult>(
    signal: AbortSignal, execute: (signal: AbortSignal) => Promise<T>, lane?: string,
  ): Promise<T | { ok: false; code: string }> {
    const sequence = lane ? new AbortController() : undefined
    if (lane && sequence) {
      this.lanes.get(lane)?.abort()
      this.lanes.set(lane, sequence)
    }
    const lifetime = sequence ? AbortSignal.any([sequence.signal, signal]) : signal
    let acquired = false
    try {
      while (this.active >= 4) {
        if (this.waiters.size >= 64) return { ok: false, code: 'QUEUE_LIMIT' }
        lifetime.throwIfAborted()
        await new Promise<void>((resolve) => {
          const wake = () => {
            lifetime.removeEventListener('abort', wake)
            this.waiters.delete(wake)
            resolve()
          }
          this.waiters.add(wake)
          lifetime.addEventListener('abort', wake, { once: true })
        })
      }
      lifetime.throwIfAborted()
      this.active++
      acquired = true
      const result = await execute(lifetime)
      lifetime.throwIfAborted()
      return result
    } catch (error) {
      if (lifetime.aborted) return { ok: false, code: signal.aborted ? 'CANCELLED' : 'STALE' }
      throw error
    } finally {
      if (acquired) this.active--
      if (this.active < 4) this.waiters.values().next().value?.()
      if (lane && this.lanes.get(lane) === sequence) this.lanes.delete(lane)
    }
  }

  private async source(sessionId: WorkspaceFileScope['sessionId'], path: string, sha256: string, signal: AbortSignal): Promise<PreviewSource> {
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence) {
      try {
        const stat = await persistence.stat(sessionId)
        if (stat && stat.sizeBytes !== undefined && stat.sizeBytes <= 4 * 1024 * 1024
          && (stat.eventCount === undefined || stat.eventCount <= 10000)) {
          const handle = await persistence.open(sessionId, 'read', { signal })
          try {
            const { events } = await handle.read(0, 10001, { signal })
            if (events.length <= 10000) return recordedSource(events, sessionId, path, sha256, handle.header.cwd)
          } finally { await handle.close() }
        }
      } catch (_unavailableSource) { /* Source remains unknown. */ }
    }
    return { sessionId, callId: null, qc: null, recordedHash: null, verified: false }
  }
  /** @param ctx - Native Host services. @param options - Runtime paths and selection limits. */
  constructor(ctx: Context, private readonly options: Config) {
    super(ctx, 'gisDataPreview')
    if (!isAbsolute(options.python) || !isAbsolute(options.workspaceRoot)) {
      throw new Error('GIS preview requires absolute python and workspaceRoot paths')
    }
    this.selectionPolicy = Object.freeze(selectionPolicySchema.parse(options.selectionPolicy))
    new GisComputerUse(ctx, options.workspaceRoot)
  }
  /**
   * Render a workspace thumbnail within the configured resource limits.
   * @param workspaceFileScope - authenticated Session workspace.
   * @param path - supported workspace file.
   * @param signal - caller cancellation.
   * @returns safe preview metadata or refusal.
   */
  @Remote
  async preview(workspaceFileScope: WorkspaceFileScope, path: string, signal: AbortSignal): Promise<PreviewResult> {
    return this.bounded(signal, async (lifetime) => {
      const result = await readPreview(
        previewRunner(),
        this.options.workspaceRoot, workspaceFileScope.workspaceRoot, path, lifetime,
      )
      if (result.ok) {
        result.value.source = await this.source(workspaceFileScope.sessionId, result.value.path, result.value.sha256, lifetime)
      }
      return result
    })
  }

  /**
   * Read a bounded dataset view and cancel superseded requests in the same lane.
   * @param workspaceFileScope - authenticated Session workspace.
   * @param path - supported workspace dataset.
   * @param request - bounded metadata, vector, or raster view.
   * @param signal - caller cancellation.
   * @returns A read-only dataset view or a refusal.
   */
  @Remote
  async inspect(workspaceFileScope: WorkspaceFileScope, path: string, request: DatasetPreviewRequest,
    signal: AbortSignal): Promise<DatasetPreviewResult> {
    const lane = isRequestObject(request) && 'requestId' in request && typeof request.requestId === 'string'
      && typeof path === 'string' && path.length <= 4096
      ? JSON.stringify([workspaceFileScope.sessionId, resolve(workspaceFileScope.workspaceRoot, path), request.kind,
        'layer' in request ? request.layer : null])
      : undefined
    return this.bounded(signal, lifetime => readDataset(
      previewRunner(),
      this.options.workspaceRoot, workspaceFileScope.workspaceRoot, path, request, lifetime, this.cache,
      (full, sha256) => this.source(workspaceFileScope.sessionId, full, sha256, lifetime),
    ), lane)
  }
  /** Retrieve a rendered Studio frame or resolve a click on that exact frame.
   * @param workspaceFileScope - Authorized Session and workspace.
   * @param path - Relative name of the already open project.
   * @param pixel - Displayed frame and pixel, or null to read the last tool pick.
   * @param signal - Request lifetime.
   * @returns Current PNG and pick, or refusal after a navigation or project change.
   */
  @Remote
  async qgisFrame(workspaceFileScope: WorkspaceFileScope, path: string, pixel: QgisPixel | null,
    signal: AbortSignal): Promise<QgisFrameResult> {
    const { sessionId, workspaceRoot } = workspaceFileScope
    const studio = this.ctx.get('gisQgisStudio') as Studio | undefined
    const session = this.ctx.get('sessions')?.get(sessionId)
    if (!studio || !session || session.header.cwd !== workspaceRoot || signal.aborted) return { ok: false }
    const owner = this.ctx.invocation?.peer.principal.kind === 'owner'
    try {
      const worker = studio.current(sessionId, workspaceRoot)
      const frame = await withPreviewFile(this.options.workspaceRoot, workspaceRoot, path, studioProjectMaxBytes, async () => {
        const preview = await worker.preview(path, pixel)
        return owner && typeof worker.interact === 'function' ? editableFrame(worker, preview) : preview
      })
      signal.throwIfAborted()
      if (this.ctx.get('sessions')?.get(sessionId) !== session
        || this.ctx.get('gisQgisStudio') !== studio || studio.current(sessionId, workspaceRoot) !== worker) return { ok: false }
      return { ok: true, frame }
    } catch { return { ok: false } }
  }

  /** Run a layer command against the owner's currently displayed Studio frame.
   * @param workspaceFileScope - Authenticated Session and workspace.
   * @param path - Relative name of the already open project.
   * @param frameKey - Revision and sequence of the displayed PNG.
   * @param command - Layer edit, attribute query or selection.
   * @param signal - Request lifetime.
   * @returns A structured refusal or the worker result, including redraw status for an acknowledged mutation.
   */
  @Remote
  async qgisInteract(workspaceFileScope: WorkspaceFileScope, path: string, frameKey: QgisFrameKey,
    command: QgisInteraction, signal: AbortSignal): Promise<QgisInteractionResult> {
    const { sessionId, workspaceRoot } = workspaceFileScope
    const peer = this.ctx.invocation?.peer
    const studio = this.ctx.get('gisQgisStudio') as Studio | undefined
    const session = this.ctx.get('sessions')?.get(sessionId)
    if (!peer || !isStudioOwner(peer) || !studio || !session || session.header.cwd !== workspaceRoot) {
      return { ok: false, code: 'UNAVAILABLE' }
    }
    if (!isRequestObject(command) || !studioLayerActions.has(command.action) || !isRequestObject(frameKey)
      || !Number.isSafeInteger(frameKey.projectRevision) || !Number.isSafeInteger(frameKey.requestSeq)) {
      return { ok: false, code: 'INVALID_INPUT' }
    }
    const lifetime = AbortSignal.any([signal, peer.signal])
    try {
      lifetime.throwIfAborted()
      const worker = studio.current(sessionId, workspaceRoot)
      const live = () => !lifetime.aborted && this.ctx.get('sessions')?.get(sessionId) === session
        && session.header.cwd === workspaceRoot && this.ctx.get('gisQgisStudio') === studio
        && studio.current(sessionId, workspaceRoot) === worker
      const reply = await withPreviewFile(this.options.workspaceRoot, workspaceRoot, path, studioProjectMaxBytes,
        async (): Promise<QgisInteractionResult> => {
          if (!live()) return { ok: false, code: 'STALE' }
          const shown = await worker.preview(path, null)
          if (!live() || shown.projectRevision !== frameKey.projectRevision || shown.requestSeq !== frameKey.requestSeq) {
            return { ok: false, code: 'STALE' }
          }
          const result = await worker.interact(frameKey.projectRevision, command)
          if (!live()) return { ok: false, code: 'STALE' }
          if (result.action === 'query_attributes') return { ok: true, result }
          try {
            const { width, height, extent } = shown
            const drawn = await worker.render({ width, height, extent }, result.projectRevision)
            const refreshed = await worker.preview(path, null)
            const frame = refreshed.requestSeq === drawn.requestSeq && refreshed.projectRevision === result.projectRevision
              ? await editableFrame(worker, refreshed) : null
            return { ok: true, result, frame }
          } catch (_redrawError) {
            return { ok: true, result, frame: null }
          }
        })
      return live() ? reply : { ok: false, code: 'STALE' }
    } catch (error) {
      const code = projectError(error)
      return { ok: false, code: code === 'INVALID_INPUT' || code === 'INVALID_EXPRESSION' || code === 'STALE'
        || code === 'DRAFT_PENDING' ? code : 'UNAVAILABLE' }
    }
  }

  /** Manage the owner's Mode B project and its print layouts under the Studio lease.
   * @param workspaceFileScope - Authenticated Session and workspace.
   * @param request - Requested Studio project or layout action.
   * @param signal - Invocation lifetime.
   * @returns Authorized state or a path-free refusal. The caller must read current state after an uncertain mutation.
   */
  @Remote
  async qgisProject(workspaceFileScope: WorkspaceFileScope, request: QgisProjectRequest, signal: AbortSignal):
  Promise<QgisProjectResult> {
    const peer = this.ctx.invocation?.peer
    const studio = this.ctx.get('gisQgisStudio') as Studio | undefined
    if (!peer || !isStudioOwner(peer) || !studio || typeof studio.projectState !== 'function') {
      return { ok: false, code: 'UNAVAILABLE' }
    }
    if (!isRequestObject(request)) return { ok: false, code: 'INVALID_INPUT' }
    try {
      return await runStudioProject(this.ctx, studio, workspaceFileScope, this.options.workspaceRoot, request,
        AbortSignal.any([signal, peer.signal]))
    } catch (error) {
      return { ok: false, code: projectError(error) }
    }
  }

  /** Dispatch a desktop tool for the owner of the current Gateway invocation.
   * @param workspaceFileScope - Authenticated Session workspace.
   * @param action - Start a helper or mint a single-use ticket.
   * @param projectId - Project from the current handover.
   * @param leaseGeneration - Generation returned by begin.
   * @param signal - Request lifetime.
   * @returns Launch or connection details only for the authorized parent page.
   */
  @Remote
  async qgisDesktop(workspaceFileScope: WorkspaceFileScope, action: 'mode_a_start' | 'mode_a_ticket',
    projectId: string, leaseGeneration: number, signal: AbortSignal): Promise<QgisDesktopResult> {
    const { sessionId, workspaceRoot } = workspaceFileScope
    const access = desktopAccess(this.ctx, workspaceFileScope, this.options.workspaceRoot, 'qgisDesktop', signal)
    if (!access) return { ok: false }
    try {
      const result = await access.studio.desktop.run(sessionId, workspaceRoot, action, projectId, leaseGeneration,
        access.invocation, signal)
      return { ok: true, backend: result.backend, ...('protocols' in result ? { ticket: result } : {}) }
    } catch { return { ok: false } }
  }

  /** Issue an attachment against the authenticated Session and the current disk revision.
   * @param workspaceFileScope - Authenticated Session and authorized root.
   * @param intent - Requested preview selection.
   * @param signal - Cancellation of the issuance request.
   * @returns A short-lived receipt or a safe refusal category.
   */
  @Remote
  async mintSelection(workspaceFileScope: WorkspaceFileScope, intent: SelectionIntent, signal: AbortSignal): Promise<SelectionResult> {
    const { sessionId, workspaceRoot } = workspaceFileScope
    const issuer = this.ctx.get('sessionController') as {
      issueSelection(id: string, read: () => Promise<string>): Promise<{ nonce: string; expiresAt: number }>
    } | undefined
    const sessions = this.ctx.get('sessions') as { get(id: string): { header: { cwd?: string } } | undefined } | undefined
    const session = sessions?.get(sessionId)
    if (!session || session.header.cwd !== workspaceRoot) return { ok: false, code: 'SESSION_DENIED' }
    if (!issuer) return { ok: false, code: 'UNAVAILABLE' }
    try {
      const studio = this.ctx.get('gisQgisStudio') as Studio | undefined
      let detailReference: SelectionDetailReference | undefined
      const read = await selectionReader({
        fits: snapshot => this.ctx.get('gisSelectionBudget')?.fits([snapshot], 0) ?? true,
        onDetail: (reference) => { detailReference = reference },
        qgis: async (selection) => {
          if (!studio || this.ctx.get('gisQgisStudio') !== studio) throw new Error('Selection unavailable')
          return studio.verifySelection(sessionId, workspaceRoot, selection)
        },
        sessionId, workspaceRoot, deployment: this.options.workspaceRoot, selectionPolicy: this.selectionPolicy,
        live: () => sessions?.get(sessionId) === session && session.header.cwd === workspaceRoot,
        inspect: (path, request) => this.inspect(workspaceFileScope, path, request, signal),
        viewer: (path, sha) => this.viewer3d(workspaceFileScope, path, sha, AbortSignal.timeout(12000)),
      }, intent)
      signal.throwIfAborted()
      const receipt = await issuer.issueSelection(sessionId, read)
      return { ok: true, ...receipt, ...(detailReference && { detailReference }) }
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined
      return { ok: false, code: selectionFailure(code) }
    }
  }

  /**
   * Read the exact HTML granted by 3D preparation to this authenticated Session.
   * @param workspaceFileScope - Authenticated Session workspace.
   * @param artifactRef - Relative viewer artifact path.
   * @param expectedSha256 - Digest recorded when the viewer was prepared.
   * @param signal - Cancels delivery.
   * @returns Verified viewer content or a refusal.
   */
  @Remote
  async viewer3d(workspaceFileScope: WorkspaceFileScope, artifactRef: string, expectedSha256: string,
    signal: AbortSignal): Promise<ViewerDeliveryResult> {
    const { sessionId, workspaceRoot } = workspaceFileScope
    const resolveGrant = () => {
      const agent = this.ctx.get('agents')?.get(sessionId) as ViewerAgent | undefined
      if (!agent || agent.id !== sessionId || agent.session?.id !== sessionId || !agent.ctx
        || agent.session !== this.ctx.get('sessions')?.get(sessionId)
        || agent.session.header.cwd !== workspaceRoot) return
      const lookup = (key: 'gisPluginActivation' | 'agentPresets') => {
        const provider = this.ctx.get(key) as {
          serviceFor?(agent: ViewerAgent, name: 'gisViewerDelivery'): ViewerDelivery | undefined
        } | undefined
        return provider?.serviceFor?.(agent, 'gisViewerDelivery')
      }
      const delivery = lookup('gisPluginActivation') ?? lookup('agentPresets')
      if (typeof delivery?.deliver === 'function') return { agent, delivery }
    }
    const grant = resolveGrant()
    if (!grant) return { ok: false, code: 'SESSION_DENIED' }
    const result = await grant.delivery.deliver(sessionId, workspaceRoot, artifactRef, expectedSha256, signal)
    if (!result.ok) return result
    if (signal.aborted) return { ok: false, code: 'CANCELLED' }
    // Do not return bytes after revocation, Session closure or a preset switch during the read.
    const live = resolveGrant()
    return live?.agent === grant.agent && live.delivery === grant.delivery
      ? result : { ok: false, code: 'SESSION_DENIED' }
  }
}
export default GisDataPreview

function isRequestObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null
}

/** Owner-only RPCs for one isolated desktop. Studio owns the leases, nonces and execution lifecycle. */
export class GisComputerUse extends TypertRemoteService {
  /** @param ctx - Owning preview plugin context.
   * @param deployment - Configured preview root.
   */
  constructor(ctx: Context, private readonly deployment: string) {
    super(ctx, 'gisComputerUse')
  }

  private call(scope: WorkspaceFileScope, method: string, request: ComputerUseController | ComputerUseDesktop,
    signal: AbortSignal): Promise<ComputerUseResult> {
    const access = desktopAccess(this.ctx, scope, this.deployment, method, signal)
    if (!access) return Promise.resolve({ ok: false, code: 'DENIED' })
    return access.studio.computerUse.dispatch(scope.sessionId, scope.workspaceRoot, access.invocation, method, request, signal)
  }

  /** Read the desktop identity and controller status.
   * @param workspaceFileScope - Gateway-resolved Session and workspace.
   * @param request - Private page identifier.
   * @param signal - Gateway request lifetime.
   * @returns Status with pending details only for the current controller.
   */
  @Remote
  getLeaseStatus(workspaceFileScope: WorkspaceFileScope, request: ComputerUseController, signal: AbortSignal): Promise<ComputerUseResult> {
    return this.call(workspaceFileScope, 'getLeaseStatus', request, signal)
  }

  /** Acquire exclusive control of the observed desktop.
   * @param workspaceFileScope - Gateway-resolved Session and workspace.
   * @param request - Page identifier and observed desktop.
   * @param signal - Gateway request lifetime.
   * @returns Status with a fresh control generation, or a refusal.
   */
  @Remote
  acquireLease(workspaceFileScope: WorkspaceFileScope, request: ComputerUseAcquire, signal: AbortSignal): Promise<ComputerUseResult> {
    return this.call(workspaceFileScope, 'acquireLease', request, signal)
  }

  /** Release control and invalidate the pending proposal.
   * @param workspaceFileScope - Gateway-resolved Session and workspace.
   * @param request - Current page and control generation.
   * @param signal - Gateway request lifetime.
   * @returns Released status or a refusal while execution is in progress.
   */
  @Remote
  releaseLease(workspaceFileScope: WorkspaceFileScope, request: ComputerUseGuard, signal: AbortSignal): Promise<ComputerUseResult> {
    return this.call(workspaceFileScope, 'releaseLease', request, signal)
  }

  /** Stage one action against a displayed frame.
   * @param workspaceFileScope - Gateway-resolved Session and workspace.
   * @param request - Controller, frame digest and bounded target.
   * @param signal - Gateway request lifetime.
   * @returns Status with a redacted preview and single-use nonce, or a refusal.
   */
  @Remote
  proposeAction(workspaceFileScope: WorkspaceFileScope, request: ComputerUseProposal, signal: AbortSignal): Promise<ComputerUseResult> {
    return this.call(workspaceFileScope, 'proposeAction', request, signal)
  }

  /** Consume one proposal and attempt execution on the same frame.
   * @param workspaceFileScope - Gateway-resolved Session and workspace.
   * @param request - Controller and pending nonce.
   * @param signal - Gateway request lifetime.
   * @returns Status after execution or a failure including unknown outcomes.
   */
  @Remote
  approveAction(workspaceFileScope: WorkspaceFileScope, request: ComputerUseDecision, signal: AbortSignal): Promise<ComputerUseResult> {
    return this.call(workspaceFileScope, 'approveAction', request, signal)
  }

  /** Discard one pending proposal without execution.
   * @param workspaceFileScope - Gateway-resolved Session and workspace.
   * @param request - Controller and pending nonce.
   * @param signal - Gateway request lifetime.
   * @returns Updated status or a refusal for a stale decision.
   */
  @Remote
  rejectAction(workspaceFileScope: WorkspaceFileScope, request: ComputerUseDecision, signal: AbortSignal): Promise<ComputerUseResult> {
    return this.call(workspaceFileScope, 'rejectAction', request, signal)
  }

  /** Revoke control and stop the observed desktop from any owner page.
   * @param workspaceFileScope - Gateway-resolved Session and workspace.
   * @param request - Project and desktop generation to stop.
   * @param signal - Gateway request lifetime.
   * @returns Stop status or an unknown outcome if cleanup failed.
   */
  @Remote
  emergencyStop(workspaceFileScope: WorkspaceFileScope, request: ComputerUseDesktop, signal: AbortSignal): Promise<ComputerUseResult> {
    return this.call(workspaceFileScope, 'emergencyStop', request, signal)
  }

  /** Read the bounded audit history for the current Session.
   * @param workspaceFileScope - Gateway-resolved Session and workspace.
   * @param request - Private page identifier.
   * @param signal - Gateway request lifetime.
   * @returns Status and redacted entries in chronological order.
   */
  @Remote
  getAuditLog(workspaceFileScope: WorkspaceFileScope, request: ComputerUseController, signal: AbortSignal): Promise<ComputerUseResult> {
    return this.call(workspaceFileScope, 'getAuditLog', request, signal)
  }
}
