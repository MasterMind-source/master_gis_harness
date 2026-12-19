/** Public style export and XML inspection over frozen workspace and registry inputs. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-gis-asset-registry'
import type { AssetSnapshot } from '@deepseek-ai/dsh-gis-asset-registry/types'
import { resolveSymbolPin, selectSvgSymbols } from '@deepseek-ai/dsh-gis-map-assets'
import { SandboxError, type SandboxSpec } from '@deepseek-ai/dsh-gis-sandbox-runner'
import {
  defineTool, validateJsonSchemaValue, valueSchemaSpecToJsonSchema, type InferValue, type ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolute, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CartographyError, cartographyReceipt, cartographyReceiptFields, cartographyXmlPolicy, digestPattern,
  integer, object, runCartographyJob, runDirectory, text, validateCartographyRuntime, workspaceFile,
  type CartographyRuntime,
} from './cartography.ts'
import { compileStyle, layerStyleSchema } from './style-spec.ts'

const plugin = 'gis-map-styling'
const worker = fileURLToPath(new URL('./style_worker.py', import.meta.url))
const xmlBytes = 4 * 2 ** 20
const format = { ...text, enum: ['qml', 'sld'] } as const
const list = { type: 'array', items: { type: 'string' }, required: true } as const
const fields = { format, layerCount: integer, renderers: list } as const
const assetPin = { type: 'string' } as const
const inspection = object({ ...fields, assetSnapshotDigest: assetPin })
const qmlFile = object({ layerId: text, path: text, sha256: text, sizeBytes: integer })
const exportReply = object({ ...fields, assetSnapshotDigest: text })
const exportSchema = valueSchemaSpecToJsonSchema(exportReply)
const inspectSchema = valueSchemaSpecToJsonSchema(inspection)
const emptySnapshot: AssetSnapshot = { schemaVersion: 1, activePacks: [],
  assetSnapshotDigest: createHash('sha256').update('{"schemaVersion":1,"activePacks":[]}\n').digest('hex') }

/** Runtime for QML and SLD tools. A registry root enables immutable symbol packs. */
export interface StyleRuntime extends CartographyRuntime {
  /** Canonical directory of the optional SVG asset registry. */
  registryRoot?: string
}

async function snapshot(ctx: Context, config: StyleRuntime, requested: string | undefined, exec: ToolRunContext) {
  const workflow = exec.toolSet && 'gisWorkflow' in exec.toolSet ? exec.toolSet.gisWorkflow : undefined
  const selected = resolveSymbolPin(requested, workflow)
  if (!selected) throw new CartographyError('ASSET_SNAPSHOT_DRIFT', 'Use the asset snapshot pinned by the workflow.')
  if (!selected.builtinOnly && config.registryRoot) {
    const registry = ctx.get('gisAssetRegistry')
    if (!registry) throw new CartographyError('REGISTRY_UNAVAILABLE', 'Enable the registry for the configured symbol store.')
    try {
      const value = await registry.registry.verifySnapshot(selected.pin)
      if (selected.pin && value.assetSnapshotDigest !== selected.pin) throw new Error('Snapshot digest differs.')
      return value
    } catch (error) {
      throw new CartographyError('ASSET_SNAPSHOT_DRIFT', 'The pinned symbol snapshot could not be verified.', { cause: error })
    }
  }
  if (selected.pin && selected.pin !== emptySnapshot.assetSnapshotDigest) {
    throw new CartographyError('ASSET_SNAPSHOT_DRIFT', 'Configure the registry containing the pinned symbol snapshot.')
  }
  return emptySnapshot
}

async function assets(selected: AssetSnapshot, selectors: string[]) {
  const rows = selectSvgSymbols(selected, selectors)
  if (!rows) throw new CartographyError('UNKNOWN_SYMBOL', 'Choose a builtin or an SVG in the pinned snapshot.')
  const inputs: SandboxSpec['inputs'] = []
  const builtins: Record<string, string> = {}
  const definitions = rows.some(row => row.packId === null) ? await builtinSymbols() : {}
  const metadata = rows.map((row, i) => {
    if (row.bytes < 1 || row.bytes > 12000) throw new CartographyError('BUDGET_EXCEEDED', 'Each SVG must fit in 12000 bytes.')
    const filename = `symbol-${i}.svg`
    if (row.packId !== null) {
      inputs.push({ path: `snapshots/${selected.assetSnapshotDigest}/assets/${row.packId}/${row.path}`,
        name: filename, maxBytes: row.bytes, sha256: row.sha256, exactBytes: true })
    } else {
      const data = definitions[row.path.slice(0, -4)]
      if (typeof data !== 'string' || Buffer.byteLength(data) !== row.bytes
        || createHash('sha256').update(data).digest('hex') !== row.sha256) {
        throw new CartographyError('ASSET_SNAPSHOT_DRIFT', 'The installed builtin SVG differs from its catalog hash.')
      }
      builtins[filename] = data
    }
    return { ...row, filename }
  })
  return { inputs, builtins, metadata }
}

async function builtinSymbols(): Promise<Record<string, unknown>> {
  const file = new URL('backend-profile.json', import.meta.resolve('@deepseek-ai/dsh-gis-map-assets'))
  const profile: unknown = JSON.parse(await readFile(file, 'utf8'))
  if (!profile || typeof profile !== 'object' || !('builtinSymbols' in profile)
    || !profile.builtinSymbols || typeof profile.builtinSymbols !== 'object') {
    throw new CartographyError('CONFIG', 'Install the map-assets builtin SVG manifest.')
  }
  return profile.builtinSymbols as Record<string, unknown>
}

function qc(): never {
  throw new CartographyError('OUTPUT_QC_FAILED', 'The checked style files differ from the request.')
}

/** @param ctx - Tool registry, workspace policy and optional asset registry.
 * @param runtime - Approved QGIS deployment and symbol store.
 * @param roots - Canonical writable workspace roots.
 */
export function registerStyleTools(ctx: Context, runtime: StyleRuntime, roots: readonly string[]): void {
  const config = { ...validateCartographyRuntime(runtime) }
  if (config.registryRoot !== undefined && (!isAbsolute(config.registryRoot) || config.registryRoot === sep
    || resolve(config.registryRoot) !== config.registryRoot || config.registryRoot.includes('\0'))) {
    throw new CartographyError('CONFIG', 'Configure an absolute asset registry root.')
  }
  const lifetime = new AbortController()
  let pending: Promise<object> | undefined
  let uncertain = false

  function authorize(exec: ToolRunContext, writable: boolean) {
    const session = exec.agent?.session
    const root = session?.header.cwd
    if (!session || session.id !== exec.agent.id || !root || !isAbsolute(root) || resolve(root) !== root
      || !roots.some(candidate => root === candidate || root.startsWith(candidate + sep))) {
      throw new CartographyError('WORKSPACE', 'Use an authenticated Session in a trusted workspace.')
    }
    const policy = ctx.sandboxPolicy.resolve({ session })
    if (policy.workspaceRoot !== root || writable && policy.mode === 'read-only') {
      throw new CartographyError('PERMISSION', 'The Session policy does not allow this style operation.')
    }
    return { root, sessionId: session.id, callId: exec.callId, plugin }
  }

  async function run<T extends object>(exec: ToolRunContext, action: (signal: AbortSignal) => Promise<T>) {
    if (uncertain) throw new CartographyError('OUTCOME_UNKNOWN', 'Inspect the previous style operation before reloading the plugin.')
    if (pending) throw new CartographyError('BUSY', 'Wait for the active style operation.')
    const signal = AbortSignal.any([exec.signal, lifetime.signal, AbortSignal.timeout(config.timeoutMs)])
    signal.throwIfAborted()
    const current = action(signal)
    pending = current
    try {
      return await current
    } catch (error) {
      if (SandboxError.requiresInspection(error)) uncertain = true
      throw error
    } finally { pending = undefined }
  }

  const exportTool = defineTool({
    name: 'map.styling.export',
    description: 'Export one QML per vector or raster layer and one multi-layer SLD. SVG markers bind to an immutable asset snapshot.',
    parameters: {
      layers: { type: 'array', items: layerStyleSchema, required: true },
      assetSnapshotDigest: { type: 'string', description: 'Optional full asset snapshot SHA-256.' },
      output: { ...text, description: 'New runs/name directory.' },
    },
    output: {
      schema: object({
        ...cartographyReceiptFields, ...fields, assetSnapshotDigest: text,
        qmlFiles: { type: 'array', items: qmlFile, required: true },
      }),
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute(args, exec) {
      return run(exec, async (signal) => {
        const { root, ...call } = authorize(exec, true)
        if (!runDirectory.test(args.output) || args.assetSnapshotDigest !== undefined && !digestPattern.test(args.assetSnapshotDigest)) {
          throw new CartographyError('INVALID_REQUEST', 'Use a new runs/name and a full asset digest when pinning symbols.')
        }
        const style = compileStyle(args.layers)
        const selected = await snapshot(ctx, config, args.assetSnapshotDigest, exec)
        const svg = await assets(selected, style.selectors)
        const { assetSnapshotDigest } = selected
        const qmlFiles = style.layers.map(layer => layer.id + '.qml')
        const files = ['style.sld', ...qmlFiles, ...svg.metadata.map(asset => asset.filename)]
        const request = { operation: 'export', layers: style.layers, assetSnapshotDigest, assets: svg.metadata,
          builtins: svg.builtins, qgisPrefix: config.qgisPrefix, qgisVersion: config.qgisVersion }
        const inputBytes = Buffer.byteLength(JSON.stringify(request)) + svg.inputs.reduce((total, file) => total + file.maxBytes, 0)
        return await runCartographyJob({ root, worker, ...(config.python && { python: config.python }),
          ...(svg.inputs.length && config.registryRoot ? { sourceRoot: config.registryRoot } : {}),
          resources: [cartographyXmlPolicy], inputs: svg.inputs, inputBytes,
          outputBytes: config.maxOutputBytes, memoryBytes: config.memoryBytes,
          destination: { path: args.output, directory: true, files },
        }, request, signal, (value, outputs) => {
          authorize(exec, true)
          if (validateJsonSchemaValue(exportSchema, value, '').length) return qc()
          const result = value as InferValue<typeof exportReply>
          const main = outputs['style.sld']
          if (!main || result.format !== 'sld' || result.assetSnapshotDigest !== assetSnapshotDigest
            || result.layerCount !== qmlFiles.length || result.renderers.some((id, i) => id !== style.layers[i]?.id)
            || result.renderers.length !== qmlFiles.length || Object.keys(outputs).length !== files.length
            || files.some(file => !Object.hasOwn(outputs, file))) return qc()
          for (const row of svg.metadata) {
            if (outputs[row.filename]?.sha256 !== row.sha256 || outputs[row.filename]?.bytes !== row.bytes) return qc()
          }
          const qml = style.layers.map(({ id }) => {
            const file = outputs[id + '.qml']
            if (!file) return qc()
            return { layerId: id, path: args.output + '/' + id + '.qml', sha256: file.sha256, sizeBytes: file.bytes }
          })
          return { ...result, qmlFiles: qml,
            ...cartographyReceipt({ ...call, tool: 'map.styling.export' },
              { path: args.output + '/style.sld', sha256: main.sha256, sizeBytes: main.bytes, mediaType: 'application/xml' }, [
                ['layerCount', result.layerCount, 'layers', 'Named layers parsed from the exported SLD'],
                ['assetSnapshotDigest', assetSnapshotDigest, 'sha256', 'Immutable snapshot used by the style worker'],
              ]),
          }
        })
      })
    },
  })

  const inspectTool = defineTool({
    name: 'map.styling.inspect',
    description: 'Validate and inspect a local QML or SLD without fetching external resources.',
    parameters: { input: { ...text, description: 'Workspace-relative .qml or .sld file.' } },
    output: {
      schema: object({ ...cartographyReceiptFields, ...fields, assetSnapshotDigest: assetPin }),
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute(args, exec) {
      return run(exec, async (signal) => {
        const { root, ...call } = authorize(exec, false)
        const format = args.input.endsWith('.qml') ? 'qml' : args.input.endsWith('.sld') ? 'sld' : undefined
        if (!format || !workspaceFile.test(args.input)) throw new CartographyError('PATH_DENIED', 'Use a local .qml or .sld file.')
        return await runCartographyJob({ root, worker, ...(config.python && { python: config.python }),
          resources: [cartographyXmlPolicy], inputs: [{ path: args.input, name: 'style.xml', maxBytes: xmlBytes }],
          inputBytes: xmlBytes + 128, outputBytes: 4096, memoryBytes: config.memoryBytes,
        }, { operation: 'inspect', format }, signal, (value, outputs, inputs) => {
          authorize(exec, false)
          if (validateJsonSchemaValue(inspectSchema, value, '').length) return qc()
          const result = value as InferValue<typeof inspection>
          const input = inputs['style.xml']
          if (!input || Object.keys(outputs).length || result.format !== format
            || result.layerCount !== result.renderers.length) return qc()
          return { ...result, ...cartographyReceipt({ ...call, tool: 'map.styling.inspect' },
            { path: args.input, sizeBytes: input.bytes, sha256: input.sha256, mediaType: 'application/xml' },
            [['layerCount', result.layerCount, 'layers', 'Layers parsed from the frozen style XML'],
              ...(result.assetSnapshotDigest ? [['assetSnapshotDigest', result.assetSnapshotDigest, 'sha256',
                'Snapshot digest recorded in the frozen style XML']] as const : [])]),
          }
        })
      })
    },
  })

  ctx.effect(() => {
    const stopExport = ctx.tools.register(exportTool)
    const stopInspect = ctx.tools.register(inspectTool)
    return async () => {
      stopInspect()
      stopExport()
      lifetime.abort()
      await Promise.allSettled([pending])
    }
  })
}
