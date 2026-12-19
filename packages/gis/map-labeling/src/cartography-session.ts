/** Authorized publication and immutable layer bindings for labeling and atlas jobs. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { layoutLayerSchema } from '@deepseek-ai/dsh-gis-map-layout'
import { CartographyError, cartographyXmlPolicy, validateCartographyRuntime, type CartographyRuntime } from '@deepseek-ai/dsh-gis-map-styling'
import { SandboxError, withSandbox, type Sandbox, type SandboxSpec } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { InferValue, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { extname, isAbsolute, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Required pinned PyQGIS deployment, authorized roots and byte ceilings. */
export interface CartographyJobConfig extends CartographyRuntime {
  /** Absolute system Python path for the PyQGIS worker. */
  python: string
  /** Canonical directories that may contain writable Session workspaces. */
  trustedRoots: string[]
  /** Combined byte limit for input datasets. */
  maxFileBytes: number
}

/** Local map layer with optional renderer QML and labeling QML. */
export const cartographyLayerSchema = {
  ...layoutLayerSchema,
  properties: {
    ...layoutLayerSchema.properties,
    labelingQml: { type: 'string', description: 'Local labeling QML produced by map.labeling.render.' },
  },
} as const

/** A local layer input with separately bound renderer and label settings. */
export type CartographyLayer = InferValue<typeof cartographyLayerSchema>

const layout = import.meta.resolve('@deepseek-ai/dsh-gis-map-layout')

/** Native layer loader, XML policy and labeling implementation staged with cartography workers. */
export const cartographyLayerResources = [
  cartographyXmlPolicy,
  fileURLToPath(new URL('./print_worker.py', layout)),
  fileURLToPath(new URL('./files.py', layout)),
  fileURLToPath(new URL('./labeling.py', import.meta.url)),
]

const workspaceFile = /^(?:[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,79}\/){0,6}[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,119}$/u
const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
const runDirectory = /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
const xmlBytes = 4 * 2 ** 20

/** Assign one sandbox alias per distinct dataset or QML path.
 * @param bindings - Ordered local layer bindings.
 * @param output - New runs/name directory.
 * @param maxFileBytes - Per-source and aggregate dataset byte ceiling.
 * @returns Sandbox inputs and logical layers with filesystem paths replaced by aliases.
 */
export function stageCartographyLayers<L extends CartographyLayer>(bindings: L[], output: string, maxFileBytes: number): {
  inputs: SandboxSpec['inputs']
  layers: (Omit<L, 'source' | 'style' | 'labelingQml'> & { alias: string; styleAlias?: string; labelingAlias?: string })[]
  inputBytes: number
} {
  if (!runDirectory.test(output) || bindings.length < 1 || bindings.length > 32
    || new Set(bindings.map(row => row.id.toLowerCase())).size !== bindings.length) {
    throw new CartographyError('INVALID_REQUEST', 'Use 1 to 32 distinct layer IDs and a new runs/name directory.')
  }
  const inputs: SandboxSpec['inputs'] = []
  const aliases = new Map<string, string>()

  function freeze(path: string, ext: string) {
    const existing = aliases.get(path)
    if (existing) return existing
    const name = `input-${aliases.size}${ext}`
    aliases.set(path, name)
    inputs.push({ path, name, maxBytes: ext === '.qml' ? xmlBytes : maxFileBytes })
    return name
  }

  const layers = bindings.map(({ source, style, labelingQml, ...layer }) => {
    const ext = extname(source).toLowerCase()
    if (!identifier.test(layer.id) || !layer.title.trim() || layer.title.length > 128 || /\p{C}/u.test(layer.title)
      || !workspaceFile.test(source) || !['.gpkg', '.geojson', '.tif', '.tiff'].includes(ext)
      || (ext === '.gpkg' ? !layer.layerName || !/^[\p{L}\p{N}_ .-]{1,100}$/u.test(layer.layerName)
        : layer.layerName !== undefined)) {
      throw new CartographyError('INVALID_LAYER', 'Bind a local dataset and its exact GeoPackage table where applicable.')
    }
    for (const qml of [style, labelingQml]) {
      if (qml !== undefined && (!workspaceFile.test(qml) || !qml.endsWith('.qml'))) {
        throw new CartographyError('INVALID_STYLE', 'Bind QML with a workspace-relative .qml path.')
      }
    }
    return { ...layer, alias: freeze(source, ext), ...(style && { styleAlias: freeze(style, '.qml') }),
      ...(labelingQml && { labelingAlias: freeze(labelingQml, '.qml') }) }
  })
  return { inputs, layers, inputBytes: maxFileBytes + inputs.filter(file => file.name.endsWith('.qml')).length * xmlBytes }
}

/** Limit the plugin to one authorized job at a time.
 * @param ctx - Context with Session sandbox policy.
 * @param config - Deployment settings, checked at plugin load.
 * @returns One operation owner for admission, reauthorization, cancellation and quiescence.
 */
export function createCartographySession(ctx: Context, config: CartographyJobConfig): {
  runtime: CartographyJobConfig
  authorize(exec: ToolRunContext): {
    root: string
    sessionId: NonNullable<ToolRunContext['agent']>['id']
    callId: ToolRunContext['callId']
  }
  run<T extends object>(exec: ToolRunContext, action: (signal: AbortSignal) => Promise<T>): Promise<T>
  dispose(): Promise<void>
} {
  const runtime = validateCartographyRuntime({ ...config, trustedRoots: [...config.trustedRoots] })
  if (!runtime.python || !runtime.trustedRoots.length || runtime.trustedRoots.some(root =>
    !isAbsolute(root) || root === sep || resolve(root) !== root || root.includes('\0'))
    || !Number.isSafeInteger(runtime.maxFileBytes) || runtime.maxFileBytes < 1 || runtime.maxFileBytes > 2 ** 30) {
    throw new CartographyError('CONFIG', 'Configure the system Python, canonical trusted roots and a bounded dataset limit.')
  }
  const lifetime = new AbortController()
  let pending: Promise<object> | undefined
  let uncertain = false

  function authorize(exec: ToolRunContext) {
    const session = exec.agent?.session
    const root = session?.header.cwd
    if (!session || session.id !== exec.agent.id || !root || !isAbsolute(root) || resolve(root) !== root
      || !runtime.trustedRoots.some(dir => root === dir || root.startsWith(dir + sep))) {
      throw new CartographyError('WORKSPACE', 'Use an authenticated Session in a trusted workspace.')
    }
    const policy = ctx.sandboxPolicy.resolve({ session })
    if (policy.workspaceRoot !== root || policy.mode === 'read-only') {
      throw new CartographyError('PERMISSION', 'Cartography export requires a writable Session workspace.')
    }
    return { root, sessionId: session.id, callId: exec.callId }
  }

  return {
    runtime,
    authorize,
    async run<T extends object>(exec: ToolRunContext, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
      if (uncertain) throw new CartographyError('OUTCOME_UNKNOWN', 'Inspect the previous export before reloading the plugin.')
      if (pending) throw new CartographyError('BUSY', 'Wait for the active cartography operation.')
      const signal = AbortSignal.any([exec.signal, lifetime.signal, AbortSignal.timeout(runtime.timeoutMs)])
      signal.throwIfAborted()
      const active = action(signal)
      pending = active
      try {
        return await active
      } catch (error) {
        if (SandboxError.requiresInspection(error)) uncertain = true
        throw error
      } finally {
        pending = undefined
      }
    },
    async dispose(): Promise<void> {
      lifetime.abort()
      if (pending) await Promise.allSettled([pending])
    },
  }
}

/** Publish the job only after checking its sandbox outputs.
 * @param spec - Frozen inputs, worker resources and optional publication destination.
 * @param request - Serializable PyQGIS operation.
 * @param signal - Operation lifetime.
 * @param verify - Reauthorize and validate the worker result against frozen inputs and readback.
 * @returns The verified result after sandbox readback and any requested atomic publication.
 */
export async function runCartographyWorker<T>(
  spec: Omit<SandboxSpec, 'stdoutBytes'>,
  request: object,
  signal: AbortSignal,
  verify: (value: unknown, outputs: Awaited<ReturnType<Sandbox['run']>>['outputs'], inputs: Sandbox['inputs']) => T,
): Promise<T> {
  return await withSandbox({ ...spec, stdoutBytes: 64 * 1024 }, signal, async (job) => {
    await job.prepare('request.json', JSON.stringify(request))
    const { stdout, outputs } = await job.run({})
    let value: unknown
    try {
      value = JSON.parse(stdout)
    } catch (error) {
      throw new CartographyError('OUTPUT_QC_FAILED', 'The PyQGIS worker returned invalid JSON.', { cause: error })
    }
    if (value && typeof value === 'object' && 'error' in value && 'message' in value
      && typeof value.error === 'string' && /^[A-Z_]{1,40}$/u.test(value.error)
      && typeof value.message === 'string' && value.message.length <= 256) {
      throw new CartographyError(value.error, value.message)
    }
    await job.readback()
    return verify(value, outputs, job.inputs)
  })
}
