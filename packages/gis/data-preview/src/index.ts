/** Authenticated native Gateway namespace for bounded Host-local file thumbnails. */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-subprocess'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { isAbsolute, resolve } from 'node:path'
import { selectionReader } from './selection.ts'
import type { SelectionIntent, SelectionResult } from './types.ts'
import { readPreview } from './preview.ts'
import { previewRunner } from './runner.ts'
import { SnapshotCache } from './snapshots.ts'
import { readDataset } from './progressive.ts'
import { recordedSource } from './preview-source.ts'
import type { DatasetPreviewRequest, DatasetPreviewResult, PreviewResult, PreviewSource, ViewerDeliveryResult } from './types.ts'
export type * from './types.ts'

// Optional Host services. Static previews also run without an Agent preset.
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
  workspaceRoot: string }
declare module '@deepseek-ai/cordis' {
  interface Context { /** Authenticated static preview service. */ gisDataPreview: GisDataPreview }
}
/** Read-only preview service; all paths are checked against deployment and Session roots. */
export class GisDataPreview extends TypertRemoteService {
  static inject = ['subprocess', 'workspaceFiles', 'typert']
  static Config: z<Config> = z.object({ python: z.string().required(), workspaceRoot: z.string().required() })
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
  /** @param ctx - native Host services. @param config - absolute local runtime and workspace paths. */
  constructor(ctx: Context, private readonly options: Config) {
    super(ctx, 'gisDataPreview')
    if (!isAbsolute(options.python) || !isAbsolute(options.workspaceRoot)) throw new Error('GIS preview requires absolute python and workspaceRoot paths')
    if (!(ctx.subprocess instanceof LocalSubprocessRuntime)) throw new Error('GIS preview requires the existing local subprocess provider')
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
        previewRunner(this.ctx.subprocess, this.options.python, this.options.workspaceRoot),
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
      previewRunner(this.ctx.subprocess, this.options.python, this.options.workspaceRoot),
      this.options.workspaceRoot, workspaceFileScope.workspaceRoot, path, request, lifetime, this.cache,
      (full, sha256) => this.source(workspaceFileScope.sessionId, full, sha256, lifetime),
    ), lane)
  }
  /** Issue an attachment against the authenticated Session and the current disk revision.
   * @param workspaceFileScope - Authenticated Session and authorized root.
   * @param intent - Requested preview selection.
   * @param signal - Cancellation of the issuance request.
   * @returns A short-lived receipt or a refusal.
   */
  @Remote
  async mintSelection(workspaceFileScope: WorkspaceFileScope, intent: SelectionIntent, signal: AbortSignal): Promise<SelectionResult> {
    const { sessionId, workspaceRoot } = workspaceFileScope
    const issuer = this.ctx.get('sessionController') as {
      issueSelection(id: string, read: () => Promise<string>): Promise<{ nonce: string; expiresAt: number }>
    } | undefined
    const sessions = this.ctx.get('sessions') as { get(id: string): { header: { cwd?: string } } | undefined } | undefined
    const session = sessions?.get(sessionId)
    if (!issuer || !session || session.header.cwd !== workspaceRoot) return { ok: false }
    try {
      const read = await selectionReader({
        sessionId, workspaceRoot, deployment: this.options.workspaceRoot,
        live: () => sessions?.get(sessionId) === session && session.header.cwd === workspaceRoot,
        inspect: (path, request) => this.inspect(workspaceFileScope, path, request, signal),
        viewer: (path, sha) => this.viewer3d(workspaceFileScope, path, sha, AbortSignal.timeout(12000)),
      }, intent)
      signal.throwIfAborted()
      return { ok: true, ...await issuer.issueSelection(sessionId, read) }
    } catch { return { ok: false } }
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
      const presets = this.ctx.get('agentPresets') as {
        serviceFor?(agent: ViewerAgent, name: 'gisViewerDelivery'): ViewerDelivery | undefined
      } | undefined
      const delivery = presets?.serviceFor?.(agent, 'gisViewerDelivery')
      if (typeof delivery?.deliver === 'function') return { agent, delivery }
    }
    const grant = resolveGrant()
    if (!grant) return { ok: false, code: 'SESSION_DENIED' }
    const result = await grant.delivery.deliver(sessionId, workspaceRoot, artifactRef, expectedSha256, signal)
    if (!result.ok) return result
    if (signal.aborted) return { ok: false, code: 'CANCELLED' }
    // Do not return bytes after a Session closes or switches presets during the read.
    const live = resolveGrant()
    return live?.agent === grant.agent && live.delivery === grant.delivery
      ? result : { ok: false, code: 'SESSION_DENIED' }
  }
}
export default GisDataPreview

function isRequestObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null
}
