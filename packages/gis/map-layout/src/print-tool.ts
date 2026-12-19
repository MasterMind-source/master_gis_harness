/** Session entry point for the portable print-layout worker. */
import type { Context } from '@deepseek-ai/cordis'
import {
  CartographyError, cartographyReceipt, cartographyReceiptFields, cartographyXmlPolicy, runCartographyJob,
  validateCartographyRuntime,
} from '@deepseek-ai/dsh-gis-map-styling'
import { SandboxError, type SandboxSpec } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { defineTool, validateJsonSchemaValue, valueSchemaSpecToJsonSchema, type InferValue, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { fileURLToPath } from 'node:url'
import { extname, isAbsolute, resolve, sep } from 'node:path'
import type { Config } from './index.ts'
import { layoutLayerSchema, layoutSpecSchema } from './layout-spec.ts'

const app = new URL('.', import.meta.url)
const worker = fileURLToPath(new URL('print_worker.py', app))
const resources = [cartographyXmlPolicy, fileURLToPath(new URL('files.py', app))]
const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
const workspaceFile = /^(?:[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,79}\/){0,6}[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,119}$/u
const runDirectory = /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
const text = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const
const object = { type: 'object', additionalProperties: false } as const
const facts = { width: integer, height: integer, frameCount: integer, insetCount: integer } as const
const reply = { ...object, properties: facts } as const
const replySchema = valueSchemaSpecToJsonSchema(reply)
const png = 'layout.png'
const qpt = 'layout.qpt'

/** @param ctx - Tool registry and sandbox policy.
 * @param config - Authorized runtime, resource limits and workspace roots.
 */
export function registerPrintTool(ctx: Context, config: Config): void {
  const runtime = validateCartographyRuntime({
    python: config.python,
    trustedRoots: [...config.trustedRoots],
    qgisPrefix: config.qgisPrefix,
    qgisVersion: config.qgisVersion,
    maxFileBytes: config.maxFileBytes,
    maxOutputBytes: config.maxOutputBytes,
    memoryBytes: config.memoryBytes,
    timeoutMs: config.timeoutMs,
  })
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
      throw new CartographyError('PERMISSION', 'Layout publication requires a writable Session workspace.')
    }
    return { root, sessionId: session.id, callId: exec.callId }
  }

  const tool = defineTool({
    name: 'map.layout.render',
    description: 'Render a multi-frame PyQGIS print layout to PNG and QPT. Supply a layout spec or import a portable QPT with new local layer bindings.',
    parameters: {
      layers: { type: 'array', items: layoutLayerSchema, required: true },
      spec: layoutSpecSchema,
      template: { type: 'string', description: 'Workspace-relative portable .qpt exported by this tool, used instead of spec.' },
      output: { ...text, description: 'New runs/name directory.' },
    },
    output: {
      schema: { ...object, properties: {
        ...cartographyReceiptFields, ...facts,
        template: { ...object, required: true, properties: { path: text, sha256: text, sizeBytes: integer } },
      } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      if (uncertain) throw new CartographyError('OUTCOME_UNKNOWN', 'Inspect the previous layout operation before reloading the plugin.')
      if (pending) throw new CartographyError('BUSY', 'Wait for the active layout operation.')
      const { root, ...call } = authorize(exec)
      if ((args.spec === undefined) === (args.template === undefined) || !runDirectory.test(args.output)
        || args.layers.length < 1 || args.layers.length > 32 || new Set(args.layers.map(layer => layer.id)).size !== args.layers.length) {
        throw new CartographyError('INVALID_REQUEST', 'Supply a spec or QPT, 1 to 32 distinct layer bindings and a new runs/name.')
      }
      const inputs: SandboxSpec['inputs'] = []
      const aliases = new Map<string, string>()
      function freeze(path: string, suffix: string) {
        const existing = aliases.get(path)
        if (existing) return existing
        const alias = `input-${aliases.size}${suffix}`
        aliases.set(path, alias)
        inputs.push({ name: alias, path, maxBytes: suffix === '.qml' ? 4 * 2 ** 20 : runtime.maxFileBytes })
        return alias
      }
      const layers = args.layers.map(({ source, style, ...layer }) => {
        const ext = extname(source).toLowerCase()
        if (!identifier.test(layer.id) || !layer.title.trim() || layer.title.length > 128 || /\p{C}/u.test(layer.title)
          || !workspaceFile.test(source) || !['.gpkg', '.geojson', '.tif', '.tiff'].includes(ext)
          || (ext === '.gpkg' ? !layer.layerName || !/^[\p{L}\p{N}_ .-]{1,100}$/u.test(layer.layerName)
            : layer.layerName !== undefined)
          || style !== undefined && (!workspaceFile.test(style) || !style.endsWith('.qml'))) {
          throw new CartographyError('INVALID_LAYER', 'Bind a literal local layer ID, name, dataset and optional QML.')
        }
        return { ...layer, alias: freeze(source, ext), ...(style !== undefined && { styleAlias: freeze(style, '.qml') }) }
      })
      if (args.template !== undefined) {
        if (!workspaceFile.test(args.template) || !args.template.endsWith('.qpt')) {
          throw new CartographyError('PATH_DENIED', 'Use a local QPT template.')
        }
        inputs.push({ name: 'template.qpt', path: args.template, maxBytes: 4 * 2 ** 20 })
      }
      const request = { spec: args.spec, layers, import: args.template !== undefined,
        qgisPrefix: runtime.qgisPrefix, qgisVersion: runtime.qgisVersion }
      const requestSize = Buffer.byteLength(JSON.stringify(request))
      if (requestSize > 64 * 1024) throw new CartographyError('INVALID_LAYOUT', 'The layout request exceeds 64 KiB.')
      const signal = AbortSignal.any([exec.signal, lifetime.signal, AbortSignal.timeout(runtime.timeoutMs)])
      const active = runCartographyJob({
        root, worker, resources, inputs, inputBytes: runtime.maxFileBytes + requestSize + 8 * 2 ** 20,
        python: runtime.python, outputBytes: runtime.maxOutputBytes, memoryBytes: runtime.memoryBytes,
        destination: { path: args.output, directory: true, files: [png, qpt] },
      }, request, signal, (value, outputs) => {
        authorize(exec)
        const image = outputs[png]
        const template = outputs[qpt]
        if (!image || !template || Object.keys(outputs).length !== 2 || validateJsonSchemaValue(replySchema, value, '').length) {
          throw new CartographyError('OUTPUT_QC_FAILED', 'Expected a verified PNG and portable QPT.')
        }
        const result = value as InferValue<typeof reply>
        if (result.width < 1 || result.height < 1 || result.width * result.height > 25_000_000
          || result.frameCount < 1 || result.frameCount > 8 || result.frameCount !== result.insetCount + 1
          || (args.spec !== undefined && args.spec.frames.length !== result.frameCount)) {
          throw new CartographyError('OUTPUT_QC_FAILED', 'The verified page dimensions or frame count differ from the request.')
        }
        return { ...result, ...cartographyReceipt({ ...call, tool: 'map.layout.render', plugin: 'gis-map-layout' },
          { path: args.output + '/' + png, sizeBytes: image.bytes, sha256: image.sha256, mediaType: 'image/png' }, [
            ['width', result.width, 'px', 'Width of the decoded PNG'],
            ['height', result.height, 'px', 'Height of the decoded PNG'],
            ['frameCount', result.frameCount, 'frames', 'Map frames in the verified portable QPT', template.sha256],
            ['insetCount', result.insetCount, 'frames', 'Inset frames in the verified portable QPT', template.sha256],
          ]), template: { path: args.output + '/' + qpt, sha256: template.sha256, sizeBytes: template.bytes },
        }
      })
      pending = active
      try {
        return await active
      } catch (error) {
        if (SandboxError.requiresInspection(error)) uncertain = true
        throw error
      } finally { pending = undefined }
    },
  })

  ctx.effect(() => {
    const stop = ctx.tools.register(tool)
    return async () => {
      stop()
      lifetime.abort()
      await Promise.allSettled([pending])
    }
  })
}
