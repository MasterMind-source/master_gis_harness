import { GisHarnessError } from '@deepseek-ai/dsh-gis-workbench-policy'
import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type {} from '@deepseek-ai/dsh-session-persistence'

/** Typed refusal with no filesystem paths in the tool response. */
export class ExportError extends GisHarnessError {
  /** @param code - stable delivery failure code. */
  constructor(code: string) {
    super(`GIS_DELIVERY_${code}: export refused, inspect Session receipts before retrying`, `GIS_DELIVERY_${code}`)
  }
}
/** @param code - refusal code. */
export function fail(code: string): never {
  throw new ExportError(code)
}
/** @param value - durable JSON. @returns Fields of a non-array object. */
export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}
/** Match only reviewed native receipt formats, including producers whose version
 * lives in a backend or nested style field. Never infer a version from a suffix.
 * @param r - parsed tool result from the invoking Session.
 * @returns Whether the producer and schema match a known pair.
 */
function approved(r: Record<string, unknown>): boolean {
  const rc = '0.2.2-rc.1'
  if (typeof r.tool !== 'string') return false
  if (r.schemaVersion === 1 && r.pluginVersion === r.toolVersion) {
    if (r.tool === 'spatial.relate') return r.plugin === 'gis-vector-spatial-join' && r.pluginVersion === '1.0.0'
    if (r.pluginVersion !== rc) return false
    switch (r.plugin) {
      case undefined:
        return r.tool === 'dataset.attributes.clean' || r.tool === 'dataset.schema_validate'
      case 'gis-vector-overlay':
        return ['vector.overlay.difference', 'vector.overlay.erase', 'vector.overlay.union', 'vector.overlay.intersection'].includes(r.tool)
      case 'gis-vector-geometry':
        return ['vector.geometry.repair', 'vector.geometry.measure', 'vector.geometry.simplify'].includes(r.tool)
      default:
        return false
    }
  }
  if (r.schemaVersion !== undefined || r.toolVersion !== undefined) return false
  switch (r.tool) {
    case 'vector.reproject':
      return r.plugin === 'gis-coordinate' && r.pluginVersion === rc
    case 'vector.topology.validate':
      return r.plugin === 'gis-vector-topology' && r.pluginVersion === rc && r.ruleSetVersion === 'topology-v1'
    case 'raster.zonal_statistics':
      return r.plugin === 'gis-raster-statistics' && r.pluginVersion === '1.0.0'
    case 'map.create_style':
      return (
        r.plugin === undefined &&
        r.pluginVersion === '1.0.0' &&
        (r.style === undefined || object(r.style).schemaVersion === 1) &&
        object(r.qc).readbackPassed === true
      )
    case 'map.produce':
    case 'map.export_layout': {
      if (r.plugin !== undefined || r.pluginVersion !== undefined) return false
      const backend = object(r.backend)
      if (backend.name !== 'PyQGIS' || backend.version !== '3.44.12-Solothurn') return false
      const layout = object(r.tool === 'map.produce' ? r.map : r.layout)
      const qc = object(r.qc)
      const { width, height } = layout
      const validLayout = r.tool === 'map.produce' && layout.thematic !== undefined
        ? object(layout.thematic).layoutVersion === 2
          && typeof width === 'number' && Number.isInteger(width) && width > 0 && width <= 4800
          && typeof height === 'number' && Number.isInteger(height) && height > 0 && height <= 4800
          && width * height <= 16_000_000
        : width === 1260 && height === 840
      return (
        validLayout &&
        object(r.output).mediaType === 'image/png' &&
        object(r.execution).state === 'completed' &&
        qc.status === 'PASSED' &&
        qc.readbackPassed === true &&
        qc.sourceMatch === true
      )
    }
    default:
      return false
  }
}

function paired(events: readonly unknown[], id: string, session: string) {
  if (!id || id.length > 128 || /[\x00-\x1f]/.test(id)) fail('RECEIPT_ID')
  let call: string | undefined
  let seq = -1
  let result: Record<string, unknown> | undefined
  for (const raw of events) {
    const event = object(raw),
      data = object(event.data),
      message = object(data.message)
    if (event.type === 'tool/call' && data.callId === id) {
      if (call !== undefined || typeof data.name !== 'string' || typeof event.seq !== 'number') fail('AMBIGUOUS')
      call = data.name
      seq = event.seq
    }
    if (event.type !== 'tool/result' || message.toolCallId !== id) continue
    if (
      !call ||
      result ||
      typeof event.seq !== 'number' ||
      event.seq <= seq ||
      message.isError !== false ||
      data.error !== undefined ||
      !Array.isArray(message.content) ||
      message.content.length !== 1
    )
      fail('RECEIPT')
    const part = object(message.content[0])
    if (part.type !== 'text' || typeof part.text !== 'string' || Buffer.byteLength(part.text) > 1048576) fail('RECEIPT')
    try {
      result = object(JSON.parse(part.text))
    } catch {
      fail('RECEIPT')
    }
  }
  if (
    !result ||
    result.tool !== call ||
    result.sessionId !== session ||
    result.callId !== id ||
    result.success !== true ||
    !approved(result)
  )
    fail('PRODUCER')
  for (const state of [result, object(result.execution)]) {
    if (
      state.error !== undefined ||
      (state.success !== undefined && state.success !== true) ||
      (state.exitCode !== undefined && state.exitCode !== 0)
    )
      fail('EXECUTION')
    for (const v of [state.state, state.status]) {
      if (v !== undefined && (typeof v !== 'string' || !/^(completed|succeeded|success)$/i.test(v))) fail('EXECUTION')
    }
  }
  if (
    result.execution !== undefined &&
    (result.execution === null || typeof result.execution !== 'object' || Array.isArray(result.execution))
  )
    fail('EXECUTION')
  return result
}

/** @param ctx - native host. @param scope - invoking Session. @param signal - operation deadline and cancellation.
 * @returns Bounded current Session receipt lookup, with a freshness check for publication.
 */
export async function receipts(ctx: Context, scope: WorkspaceFileScope, signal: AbortSignal) {
  const store = ctx.sessionPersistence
  const { sessionId, workspaceRoot } = scope
  const initial = await store.stat(sessionId, { signal })
  if (
    !initial ||
    initial.header.id !== sessionId ||
    initial.header.cwd !== workspaceRoot ||
    initial.sizeBytes === undefined ||
    initial.sizeBytes > 16 * 2 ** 20 ||
    (initial.eventCount ?? 0) > 20000
  )
    fail('SESSION')
  const handle = await store.open(sessionId, 'read', { signal })
  try {
    if (handle.header.id !== sessionId || handle.header.cwd !== workspaceRoot) fail('SESSION')
    const { events } = await handle.read(0, 20001, { signal })
    if (events.length > 20000 || Buffer.byteLength(JSON.stringify(events)) > 16 * 2 ** 20) fail('SESSION_LIMIT')
    const current = async () => {
      const stat = await store.stat(sessionId, { signal })
      if (!stat || stat.revision !== initial.revision || stat.header.cwd !== workspaceRoot || stat.header.id !== sessionId) {
        fail('SESSION_CHANGED')
      }
    }
    await current()
    return { get: (id: string) => paired(events, id, sessionId), current }
  } finally {
    await handle.close()
  }
}
