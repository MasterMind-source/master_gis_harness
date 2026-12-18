/** Read only compact metadata from the authenticated preview provider. */
import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { ContextItem } from '@deepseek-ai/dsh-gis-agent-context'
import type {} from '@deepseek-ai/dsh-gis-data-preview'

type Metadata = { geometry?: string; crs?: string; bands?: number; extent?: number[] }
/** Authorized preview facts retained only for the live file revision. */
export type MetadataCache = Map<string, { version: string; metadata: Metadata }>

/** Read an authorized revision, withholding all native paths, labels and diagnostic text.
 * @param ctx - Profile services.
 * @param scope - Session workspace.
 * @param item - Already authorized file reference.
 * @param cache - Session-local bounded metadata entries.
 * @param signal - Step cancellation.
 * @returns Compact inspected fields or unknown values for unsupported formats.
 */
export async function metadataFor(ctx: Context, scope: WorkspaceFileScope, item: ContextItem,
  cache: MetadataCache, signal: AbortSignal): Promise<Metadata> {
  const { relativePath: path, file } = item
  const preview = ctx.get('gisDataPreview')
  if (!preview || !file.version || !/\.(?:gpkg|geojson|fgb|tiff?)$/iu.test(path)) return {}
  const cached = cache.get(path)
  if (cached?.version === file.version) return cached.metadata
  const result = await preview.inspect(scope, path, { kind: 'metadata' }, signal)
  signal.throwIfAborted()
  if (!result.ok) {
    if (['PERMISSION', 'SYMLINK', 'OUTSIDE_WORKSPACE', 'CHANGED', 'NOT_FOUND'].includes(result.code)) {
      throw new Error('GIS resource authorization or revision changed')
    }
    if (['FORMAT', 'LIMIT', 'TOO_LARGE'].includes(result.code)) cache.set(path, { version: file.version, metadata: {} })
    return {}
  }
  if (result.value.kind !== 'metadata') return {}
  const { raster, layers } = result.value
  const first = layers[0]
  const crs = raster?.crs ?? first?.crs
  const bounds = raster ? raster.bounds : first?.bounds
  const metadata: Metadata = {}
  if (crs && /^[a-z0-9_]+:[0-9]+$/iu.test(crs)) metadata.crs = crs
  if (bounds) metadata.extent = [bounds.west, bounds.south, bounds.east, bounds.north]
  if (raster) metadata.bands = raster.bands
  if (first) metadata.geometry = first.geometry
  if ((await ctx.workspaceFiles.stat(scope, path, signal)).version !== file.version) throw new Error('GIS file changed during inspection')
  cache.set(path, { version: file.version, metadata })
  return metadata
}
