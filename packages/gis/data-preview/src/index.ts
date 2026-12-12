/** Authenticated native Gateway namespace for bounded Host-local file thumbnails. */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-subprocess'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { isAbsolute } from 'node:path'
import { readPreview } from './preview.ts'
import { previewRunner } from './runner.ts'
import { readDataset } from './progressive.ts'
import { recordedSource } from './preview-source.ts'
import type { DatasetPreviewRequest, DatasetPreviewResult, PreviewResult } from './types.ts'
export type * from './types.ts'
/** Explicit deployment choices; no engine selection or analysis ownership. */
export interface Config { python: string; workspaceRoot: string }
declare module '@deepseek-ai/cordis' {
  interface Context { /** Authenticated static preview service. */ gisDataPreview: GisDataPreview }
}
/** Read-only preview service; all paths are checked against deployment and Session roots. */
export class GisDataPreview extends TypertRemoteService {
  static inject = ['subprocess', 'workspaceFiles', 'typert']
  static Config: z<Config> = z.object({ python: z.string().required(), workspaceRoot: z.string().required() })
  private previewing = false
  /** @param ctx - native Host services. @param config - absolute local runtime and workspace paths. */
  constructor(ctx: Context, private readonly options: Config) {
    super(ctx, 'gisDataPreview')
    if (!isAbsolute(options.python) || !isAbsolute(options.workspaceRoot)) throw new Error('GIS preview requires absolute python and workspaceRoot paths')
    if (!(ctx.subprocess instanceof LocalSubprocessRuntime)) throw new Error('GIS preview requires the existing local subprocess provider')
  }
  /**
   * @param workspaceFileScope - authenticated Session workspace.
   * @param path - supported workspace file.
   * @param signal - caller cancellation.
   * @returns safe preview metadata or refusal.
   */
  @Remote
  async preview(workspaceFileScope: WorkspaceFileScope, path: string, signal: AbortSignal): Promise<PreviewResult> {
    if (this.previewing) return { ok: false, code: 'BUSY' }
    this.previewing = true
    try {
      const result = await readPreview(
        previewRunner(this.ctx.subprocess, this.options.python, this.options.workspaceRoot),
        this.options.workspaceRoot, workspaceFileScope.workspaceRoot, path, signal,
      )
      if (result.ok) {
        result.value.source = { sessionId: workspaceFileScope.sessionId, callId: null, qc: null }
        const persistence = this.ctx.get('sessionPersistence')
        // Missing/oversized source identity never invents a call identity or prevents viewing a safe file.
        if (persistence) {
          try {
            const stat = await persistence.stat(workspaceFileScope.sessionId)
            if (stat && stat.sizeBytes !== undefined && stat.sizeBytes <= 4 * 1024 * 1024
              && (stat.eventCount === undefined || stat.eventCount <= 10000)) {
              const handle = await persistence.open(workspaceFileScope.sessionId, 'read', { signal })
              try {
                const { events } = await handle.read(0, 10001, { signal })
                if (events.length <= 10000) {
                  result.value.source = recordedSource(events, workspaceFileScope.sessionId, result.value.path, result.value.sha256)
                }
              } finally { await handle.close() }
            }
          } catch (_unavailableSource) { /* Unavailable source identity stays explicitly unknown. */ }
        }
      }
      return result
    } finally { this.previewing = false }
  }

  /**
   * @param workspaceFileScope - authenticated Session workspace.
   * @param path - supported workspace dataset.
   * @param request - bounded metadata, vector, or raster view.
   * @param signal - caller cancellation.
   * @returns A read-only dataset view or a refusal.
   */
  @Remote
  async inspect(workspaceFileScope: WorkspaceFileScope, path: string, request: DatasetPreviewRequest,
    signal: AbortSignal): Promise<DatasetPreviewResult> {
    if (this.previewing) return { ok: false, code: 'BUSY' }
    this.previewing = true
    try {
      return await readDataset(previewRunner(this.ctx.subprocess, this.options.python, this.options.workspaceRoot),
        this.options.workspaceRoot, workspaceFileScope.workspaceRoot, path, request, signal)
    } finally { this.previewing = false }
  }
}
export default GisDataPreview
