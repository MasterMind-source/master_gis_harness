/** Checked request and response envelopes for a Session-scoped QGIS desktop backend. */
import { lstat, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { GisPolicyError, type GisPolicyCode } from './errors.ts'

/** Current project identity, state and saved-file identity. */
export interface QgisProjectMetadata {
  path: string
  revision: number
  dirty: boolean
  crs: string
  title: string
  sha256?: string
}

/** Layer identity and data revision used by selection requests. */
export interface QgisLayerMetadata {
  layerId: string
  name: string
  kind: 'vector' | 'raster'
  dataDigest: string
  crs: string
  visible: boolean
}

/** Page size and page count reported by the project layout. */
export interface QgisLayoutMetadata {
  layoutId: string
  name: string
  pages: { widthMm: number; heightMm: number }[]
}

/** Use an approved XML style file or bounded simple symbology. */
export type QgisStyle = { format: 'qml' | 'sld'; path: string } | {
  format: 'symbology'
  color: string
  opacity: number
  strokeWidthMm?: number
}

type Fid = number | string
type Revision = { revision: number }
type Layer = { layerId: string }
type Layout = { layoutId: string }
type SelectionIds = { fid: Fid; fids?: never } | { fid?: never; fids: Fid[] }
type ExportFormat = 'pdf' | 'png' | 'svg'
type Empty = Record<string, never>

/** Identity of a selectable layer at one project and data revision. */
export type QgisSelectionRef = Revision & Layer & { dataDigest: string }

/** Selection IDs qualified by the revision and data they address. */
export type QgisSelection = QgisSelectionRef & { fids: Fid[] }

interface Params {
  project_inspect: Empty
  project_open: Revision & { path: string }
  project_save: Revision
  project_revision: Empty
  layer_list: Empty
  layer_add: Revision & { path: string; name: string; layer?: string }
  layer_remove: Revision & Layer
  layer_visibility: Revision & Layer & { visible: boolean }
  layer_order: Revision & { layerIds: string[] }
  layer_metadata: Layer
  style_get: Layer & { format: QgisStyle['format'] }
  style_apply: Revision & Layer & { style: QgisStyle }
  layout_list: Empty
  layout_inspect: Layout
  layout_export: Revision & Layout & { path: string; format: ExportFormat; dpi: number }
  selection_get: QgisSelectionRef
  selection_set: QgisSelectionRef & SelectionIds
  selection_clear: QgisSelectionRef
}

interface Values {
  project_inspect: QgisProjectMetadata
  project_open: QgisProjectMetadata
  project_save: QgisProjectMetadata
  project_revision: Revision
  layer_list: QgisLayerMetadata[]
  layer_add: Revision & QgisLayerMetadata
  layer_remove: Revision & Layer
  layer_visibility: Revision & Layer & { visible: boolean }
  layer_order: Revision & { layerIds: string[] }
  layer_metadata: QgisLayerMetadata
  style_get: Layer & ({ format: 'qml' | 'sld'; document: string } | Extract<QgisStyle, { format: 'symbology' }>)
  style_apply: Revision & Layer
  layout_list: QgisLayoutMetadata[]
  layout_inspect: QgisLayoutMetadata
  layout_export: Revision & {
    layout: QgisLayoutMetadata
    path: string
    format: ExportFormat
    sizeBytes: number
    sha256: string
  }
  selection_get: QgisSelection
  selection_set: QgisSelection
  selection_clear: QgisSelection
}

/** Wire method name, shared with the raw MCP inventory. */
export type QgisDesktopMethod = keyof Params

/** A versioned request with method-specific arguments. */
export type QgisDesktopRequest<M extends QgisDesktopMethod = QgisDesktopMethod> = {
  [K in M]: { version: 1; method: K; params: Params[K] }
}[M]

/** Versioned result with a stable error code on refusal. */
export type QgisDesktopResult<M extends QgisDesktopMethod = QgisDesktopMethod> = {
  [K in M]: { version: 1; ok: true; method: K; value: Values[K] }
}[M] | { version: 1; ok: false; error: { code: GisPolicyCode; message: string } }

/** Backend for one project. It owns QGIS state and filesystem operations on its Qt thread.
 * Mutations must enforce their preconditions at execution, including if external edits are possible.
 * File operations must open only beneath the bound workspace, reject links at use and publish new exports exclusively.
 */
export type QgisDesktopBackend = {
  [M in QgisDesktopMethod]?: (params: Params[M]) => Promise<Values[M]>
}

/** Operator-owned permissions for one project and authenticated Session. */
export interface QgisDesktopPolicy {
  endpoint: string
  sessionId: string
  workspaceRoot: string
  projectPath: string
  methods: readonly QgisDesktopMethod[]
  /** Reviewed QML and SLD files relative to the workspace. */
  stylePaths?: readonly string[]
}

type Check = (value: unknown) => boolean
type Fields = Readonly<Record<string, Check>>

function record(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function fields(value: unknown, required: Fields, optional: Fields = {}): value is Record<string, unknown> {
  return record(value) && Object.entries(required).every(([key, check]) => Object.hasOwn(value, key) && check(value[key]))
    && Object.entries(value).every(([key, item]) => Object.hasOwn(required, key)
      || (Object.hasOwn(optional, key) && optional[key]?.(item)))
}

const text = (pattern: RegExp): Check => value => typeof value === 'string' && pattern.test(value)
const id = text(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/u)
const name = text(/^[\p{L}\p{M}\p{N}_][\p{L}\p{M}\p{N}_ .-]{0,127}$/u)
const digest = text(/^[a-f0-9]{64}$/u)
const boolean: Check = value => typeof value === 'boolean'
const number = (min: number, max: number, integer = false): Check => value =>
  typeof value === 'number' && value >= min && value <= max && (!integer || Number.isSafeInteger(value))
const oneOf = (...choices: string[]): Check => value => typeof value === 'string' && choices.includes(value)
const path: Check = value => typeof value === 'string' && Buffer.byteLength(value) <= 1024
  && value.split('/').every(part => /^[\p{L}\p{M}\p{N}_-][\p{L}\p{M}\p{N}_ .-]*$/u.test(part)
    && Buffer.byteLength(part) <= 255 && !/[. ]$/u.test(part)
    && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(part))
const suffix = (extensions: RegExp): Check => value => path(value) && typeof value === 'string' && extensions.test(value)
const projectPath = suffix(/\.qgz$/iu)
const stylePath = suffix(/\.(qml|sld)$/iu)
const layerPath = suffix(/\.(gpkg|tif|tiff)$/iu)

const fid: Check = (value) => {
  if (typeof value === 'number') return Number.isSafeInteger(value)
  return typeof value === 'string' && /^(?:0|-?[1-9][0-9]{0,18})$/u.test(value)
    && BigInt(value) >= -(2n ** 63n) && BigInt(value) < 2n ** 63n
}
const isArray = (value: unknown): value is readonly unknown[] => Array.isArray(value)
const list = (check: Check, max: number): Check => value => isArray(value) && value.length <= max
  && [...value].every(check) && new Set(value.map(String)).size === value.length
const fids = list(fid, 10_000)
const revision = { revision: number(0, Number.MAX_SAFE_INTEGER, true) }
const layer = { layerId: id }
const layout = { layoutId: id }
const selection = { ...revision, ...layer, dataDigest: digest }
const format = oneOf('qml', 'sld', 'symbology')
const exportFormat = oneOf('pdf', 'png', 'svg')
const style: Check = value => record(value) && (value.format === 'symbology'
  ? fields(value, { format: oneOf('symbology'), color: text(/^#[0-9a-f]{6}$/iu), opacity: number(0, 1) },
    { strokeWidthMm: number(0, 20) })
  : fields(value, { format: oneOf('qml', 'sld'), path: stylePath }) && typeof value.path === 'string'
    && typeof value.format === 'string' && value.path.toLowerCase().endsWith('.' + value.format))

const checks = {
  project_inspect: value => fields(value, {}),
  project_open: value => fields(value, { ...revision, path: projectPath }),
  project_save: value => fields(value, revision),
  project_revision: value => fields(value, {}),
  layer_list: value => fields(value, {}),
  layer_add: value => fields(value, { ...revision, path: layerPath, name }, { layer: text(/^[A-Za-z][A-Za-z0-9_]{0,62}$/u) })
    && typeof value.path === 'string' && (/\.gpkg$/iu.test(value.path) === Object.hasOwn(value, 'layer')),
  layer_remove: value => fields(value, { ...revision, ...layer }),
  layer_visibility: value => fields(value, { ...revision, ...layer, visible: boolean }),
  layer_order: value => fields(value, { ...revision, layerIds: list(id, 1_000) }),
  layer_metadata: value => fields(value, layer),
  style_get: value => fields(value, { ...layer, format }),
  style_apply: value => fields(value, { ...revision, ...layer, style }),
  layout_list: value => fields(value, {}),
  layout_inspect: value => fields(value, layout),
  layout_export: value => fields(value, { ...revision, ...layout, path, format: exportFormat, dpi: number(36, 600, true) })
    && typeof value.path === 'string' && typeof value.format === 'string' && value.path.toLowerCase().endsWith('.' + value.format),
  selection_get: value => fields(value, selection),
  selection_set: value => fields(value, { ...selection, fid }) || fields(value, { ...selection, fids })
    && Array.isArray(value.fids) && value.fids.length > 0,
  selection_clear: value => fields(value, selection),
} satisfies Record<QgisDesktopMethod, Check>

const label: Check = value => typeof value === 'string' && value.isWellFormed() && Buffer.byteLength(value) <= 512
  && !/[\u0000-\u001f\u007f]/u.test(value)
const document: Check = value => typeof value === 'string' && value.isWellFormed()
  && Buffer.byteLength(value) <= 1024 * 1024
const projectMetadata: Check = value => fields(value, {
  ...revision, path: projectPath, dirty: boolean, crs: label, title: label,
}, { sha256: digest })
const layerMetadata = { ...layer, name: label, kind: oneOf('vector', 'raster'), dataDigest: digest, crs: label, visible: boolean }
const layoutMetadata: Check = value => fields(value, { ...layout, name: label,
  pages: pages => isArray(pages) && pages.length <= 100 && [...pages].every(page =>
    fields(page, { widthMm: number(0.1, 10_000), heightMm: number(0.1, 10_000) })),
})
const rows = (check: Check): Check => value => isArray(value) && value.length <= 1_000 && [...value].every(check)
const selectionResult: Check = value => fields(value, { ...selection, fids })

const resultChecks = {
  project_inspect: projectMetadata,
  project_open: projectMetadata,
  project_save: projectMetadata,
  project_revision: value => fields(value, revision),
  layer_list: rows(value => fields(value, layerMetadata)),
  layer_add: value => fields(value, { ...revision, ...layerMetadata }),
  layer_remove: value => fields(value, { ...revision, ...layer }),
  layer_visibility: value => fields(value, { ...revision, ...layer, visible: boolean }),
  layer_order: value => fields(value, { ...revision, layerIds: list(id, 1_000) }),
  layer_metadata: value => fields(value, layerMetadata),
  style_get: value => fields(value, { ...layer, format: oneOf('qml', 'sld'), document })
    || fields(value, { ...layer, format: oneOf('symbology'), color: text(/^#[0-9a-f]{6}$/iu), opacity: number(0, 1) },
      { strokeWidthMm: number(0, 20) }),
  style_apply: value => fields(value, { ...revision, ...layer }),
  layout_list: rows(layoutMetadata),
  layout_inspect: layoutMetadata,
  layout_export: value => fields(value, { ...revision, layout: layoutMetadata, path, format: exportFormat,
    sizeBytes: number(1, Number.MAX_SAFE_INTEGER, true), sha256: digest }),
  selection_get: selectionResult,
  selection_set: selectionResult,
  selection_clear: selectionResult,
} satisfies Record<QgisDesktopMethod, Check>

const revisionReads = new Set<QgisDesktopMethod>(['selection_get', 'selection_set', 'selection_clear'])

const writes = new Set<QgisDesktopMethod>([
  'project_open', 'project_save', 'layer_add', 'layer_remove', 'layer_visibility', 'layer_order',
  'style_apply', 'layout_export', 'selection_set', 'selection_clear',
])

/** Recognize an exact desktop method name.
 * @param name - Raw method.
 * @returns Whether the name is declared by the protocol.
 */
export function isQgisDesktopMethod(name: unknown): name is QgisDesktopMethod {
  return typeof name === 'string' && Object.hasOwn(checks, name)
}

/** Validate a desktop method's arguments before connecting them to a backend.
 * @param method - Declared method.
 * @param params - Untrusted input.
 * @returns Validated method parameters.
 */
export function parseQgisDesktopParams<M extends QgisDesktopMethod>(method: M, params: unknown): Params[M] {
  if (!checks[method](params)) throw new GisPolicyError('INVALID_ARGUMENT', 'Invalid QGIS method parameters')
  return params as Params[M]
}

async function entry(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
  }
}

async function checkedPath(root: string, relative: string, create: boolean): Promise<void> {
  const target = join(root, relative)
  try {
    if (await realpath(root) !== root || await realpath(dirname(target)) !== dirname(target)) throw new Error('Directory changed')
    if (create) {
      const existing = await entry(target)
      if (existing) throw new Error('Destination exists')
    } else {
      const stat = await lstat(target)
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('Expected a regular file')
      if (/\.gpkg$/iu.test(relative) && (await entry(target + '-wal')
        || await entry(target + '-journal'))) throw new Error('GeoPackage has pending writes')
    }
  } catch (cause) {
    throw new GisPolicyError('PATH_DENIED', 'Use an approved workspace file or an unused export path', { cause })
  }
}

/**
 * Bind a serialized protocol dispatcher to an authenticated endpoint, Session and project.
 * A failed backend mutation blocks dispatch until the owner verifies the project and replaces the dispatcher.
 * @param source - Explicit method and file permissions.
 * @param backend - QGIS methods owned by the bound project.
 * @returns A request handler. Caller identity must come from the authenticated transport.
 */
export function createQgisDesktopProtocol(source: QgisDesktopPolicy, backend: QgisDesktopBackend):
(caller: { endpoint: string; sessionId: string }, request: unknown) => Promise<QgisDesktopResult> {
  const { endpoint, sessionId, workspaceRoot, projectPath: project } = source
  const allowed = new Set(source.methods)
  const approvedStyles = new Set(source.stylePaths)
  const handlers: QgisDesktopBackend = { ...backend }
  if (!id(endpoint) || !sessionId || !isAbsolute(workspaceRoot) || resolve(workspaceRoot) !== workspaceRoot
    || dirname(workspaceRoot) === workspaceRoot || !projectPath(project) || [...approvedStyles].some(item => !stylePath(item))) {
    throw new GisPolicyError('INVALID_ARGUMENT', 'Invalid QGIS endpoint policy')
  }
  for (const method of allowed) {
    if (!isQgisDesktopMethod(method) || !Object.hasOwn(handlers, method) || typeof handlers[method] !== 'function') {
      throw new GisPolicyError('METHOD_DENIED', 'Configured QGIS method has no handler')
    }
  }
  if ([...allowed].some(method => writes.has(method) || revisionReads.has(method)) && !handlers.project_revision) {
    throw new GisPolicyError('METHOD_DENIED', 'QGIS revision checks require a project revision handler')
  }
  if ([...allowed].some(method => revisionReads.has(method)) && !handlers.layer_metadata) {
    throw new GisPolicyError('METHOD_DENIED', 'QGIS selection requires a layer metadata handler')
  }
  let busy = false
  let unknown = false

  async function invoke<M extends QgisDesktopMethod>(method: M, payload: unknown): Promise<Values[M]> {
    const params = parseQgisDesktopParams(method, structuredClone(payload))
    if ('revision' in params) {
      const current = await handlers.project_revision?.({})
      if (current?.revision !== params.revision) throw new GisPolicyError('REVISION_MISMATCH', 'Refresh the project revision')
    }
    if ('dataDigest' in params) {
      const current = await handlers.layer_metadata?.({ layerId: params.layerId })
      if (current?.layerId !== params.layerId || current.kind !== 'vector' || current.dataDigest !== params.dataDigest) {
        throw new GisPolicyError('DATA_DIGEST_MISMATCH', 'Refresh the vector layer before selecting features')
      }
    }
    if (method === 'project_open' || method === 'project_save') {
      if ('path' in params && params.path !== project) throw new GisPolicyError('PATH_DENIED', 'Project is outside the endpoint policy')
      await checkedPath(workspaceRoot, project, false)
    } else if ('path' in params) {
      await checkedPath(workspaceRoot, params.path, method === 'layout_export')
    } else if ('style' in params && 'path' in params.style) {
      if (!approvedStyles.has(params.style.path)) throw new GisPolicyError('PATH_DENIED', 'Style file is undeclared')
      await checkedPath(workspaceRoot, params.style.path, false)
    }
    const handler = handlers[method]
    if (!handler) throw new GisPolicyError('METHOD_DENIED', 'QGIS method is undeclared')
    try {
      const value = await handler(params)
      const checked: unknown = value
      if (!resultChecks[method](checked)) throw new Error('Invalid QGIS response')
      if ((method === 'project_inspect' || method === 'project_open' || method === 'project_save')
        && (!record(checked) || checked.path !== project)) throw new Error('Unexpected project identity')
      if ('layerId' in params && (!record(checked) || checked.layerId !== params.layerId)) {
        throw new Error('Unexpected layer identity')
      }
      if ((method === 'layout_inspect' && 'layoutId' in params && (!record(checked) || checked.layoutId !== params.layoutId))
        || (method === 'style_get' && 'format' in params && (!record(checked) || checked.format !== params.format))) {
        throw new Error('Unexpected QGIS response identity')
      }
      if ('revision' in params && record(checked) && typeof checked.revision === 'number'
        && checked.revision < params.revision) throw new Error('Obsolete project revision')
      if (method === 'layout_export' && (!record(checked) || !('path' in params) || !('layoutId' in params)
        || !('format' in params) || checked.path !== params.path || checked.format !== params.format
        || !record(checked.layout) || checked.layout.layoutId !== params.layoutId)) throw new Error('Unexpected export identity')
      if ('dataDigest' in params) {
        if (!record(checked) || !Array.isArray(checked.fids) || checked.revision !== params.revision
          || checked.layerId !== params.layerId || checked.dataDigest !== params.dataDigest) {
          throw new Error('Unexpected selection identity')
        }
        const requested = 'fid' in params ? [params.fid] : 'fids' in params ? params.fids : undefined
        const expected = requested && new Set(requested.map(String))
        if ((method === 'selection_clear' && checked.fids.length)
          || (expected && (checked.fids.length !== expected.size || checked.fids.some(id => !expected.has(String(id)))))) {
          throw new Error('Unexpected selection IDs')
        }
      }
      return value
    } catch (cause) {
      if (writes.has(method)) {
        unknown = true
        throw new GisPolicyError('UNKNOWN_OUTCOME', 'Verify the project before resuming QGIS operations', { cause })
      }
      throw new GisPolicyError('BACKEND_ERROR', 'QGIS could not complete the read', { cause })
    }
  }

  return async (caller: { endpoint: string; sessionId: string }, request: unknown): Promise<QgisDesktopResult> => {
    try {
      if (caller.endpoint !== endpoint || caller.sessionId !== sessionId) {
        throw new GisPolicyError('ENDPOINT_DENIED', 'QGIS endpoint or Session is not authorized')
      }
      if (!fields(request, { version: value => value === 1, method: () => true, params: record })) {
        throw new GisPolicyError('INVALID_ARGUMENT', 'Expected a version 1 QGIS request')
      }
      const { method, params } = request
      if (!isQgisDesktopMethod(method) || !allowed.has(method)) {
        throw new GisPolicyError('METHOD_DENIED', 'QGIS method is undeclared')
      }
      if (unknown) throw new GisPolicyError('UNKNOWN_OUTCOME', 'Verify the project before resuming QGIS operations')
      if (busy) throw new GisPolicyError('BUSY', 'A QGIS request is already running')
      busy = true
      try {
        const value = await invoke(method, params)
        return { version: 1, ok: true, method, value } as QgisDesktopResult
      } finally {
        busy = false
      }
    } catch (error) {
      return { version: 1, ok: false, error: error instanceof GisPolicyError
        ? { code: error.code, message: error.message }
        : { code: 'BACKEND_ERROR', message: 'QGIS could not complete the request' } }
    }
  }
}
