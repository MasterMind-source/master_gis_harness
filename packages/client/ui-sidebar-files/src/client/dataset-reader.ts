/** Session-scoped metadata from the optional GIS preview Remote. */
import type { ClientRemote } from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-gis-data-preview/remote'
import type { DatasetLayer } from '@deepseek-ai/dsh-gis-data-preview/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** One file's layer list, validated against the workspace file version. */
export interface LayerList {
  version: string
  bytes: number | undefined
  layers: DatasetLayer[]
  totalLayers: number
}

/** Read or revalidate the current row. A refused or changed file has no usable list. */
export type ReadLayers = (path: string, cached: LayerList | undefined, signal: AbortSignal) => Promise<LayerList | undefined>

/** Bind the two authenticated reads to the same Session.
 * @param remote - workspace stat and GIS inspection methods.
 * @param sessionId - owning Session.
 * @returns a reader that discards results racing a file replacement.
 */
export function datasetReader(remote: {
  workspaceFiles: Pick<ClientRemote['workspaceFiles'], 'stat'>
  gisDataPreview: Pick<ClientRemote['gisDataPreview'], 'inspect'>
}, sessionId: SessionId): ReadLayers {
  return async (path, cached, signal) => {
    const before = await remote.workspaceFiles.stat(sessionId, path, signal)
    if (!before.ok || signal.aborted) return
    const { version, bytes } = before.value
    if (cached?.version === version && cached.bytes === bytes) return cached
    const reply = await remote.gisDataPreview.inspect(sessionId, path, { kind: 'metadata' }, signal)
    signal.throwIfAborted()
    if (!reply.ok || !reply.value.ok || reply.value.value.kind !== 'metadata') return
    const { layers, totalLayers } = reply.value.value
    const after = await remote.workspaceFiles.stat(sessionId, path, signal)
    if (!after.ok || after.value.version !== version || after.value.bytes !== bytes) return
    return { version, bytes, layers, totalLayers }
  }
}
