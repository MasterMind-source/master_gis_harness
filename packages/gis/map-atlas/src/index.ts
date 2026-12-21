/** Native multi-page atlas planning and atomic delivery. @module */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import {
  cartographyJobConfig, cartographyLayerResources, cartographyLayerSchema, createCartographySession,
  runCartographyWorker, stageCartographyLayers, type CartographyJobConfig,
} from '@deepseek-ai/dsh-gis-map-labeling'
import { CartographyError, cartographyReceipt, cartographyReceiptFields } from '@deepseek-ai/dsh-gis-map-styling'
import { defineTool, validateJsonSchemaValue, valueSchemaSpecToJsonSchema, type InferValue } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { atlasFilename, atlasFormats, atlasSpecSchema } from './spec.ts'

export { atlasFilename, atlasFormats, atlasSpecSchema } from './spec.ts'
export type { AtlasFormat, AtlasSpec } from './spec.ts'
export { cartographyLayerSchema as atlasLayerSchema } from '@deepseek-ai/dsh-gis-map-labeling'
export type { CartographyLayer as AtlasLayer } from '@deepseek-ai/dsh-gis-map-labeling'

/** Cordis name for the canonical atlas plugin. */
export const name = 'dsh-gis-map-atlas'
/** Providers required for authorized Session tool registration. */
export const inject = ['tools', 'sandboxPolicy']
/** Atlas exports share the labeling worker deployment limits. */
export type Config = CartographyJobConfig
/** Deployment settings for the offscreen atlas worker. */
export const Config: typeof cartographyJobConfig = cartographyJobConfig

const tool = 'map.atlas.export'
const worker = fileURLToPath(new URL('./atlas_worker.py', import.meta.url))
const manifestName = 'atlas.json'
const integer = { type: 'integer', required: true } as const
const text = { type: 'string', required: true } as const
const object = { type: 'object', additionalProperties: false } as const
const format = { ...text, enum: atlasFormats } as const
const pageProperties = { pageIndex: integer, featureId: text, pageName: text } as const
const page = { ...object, properties: pageProperties } as const
const file = { ...object, properties: { format, file: text, bytes: integer, sha256: text } } as const
const pageWithFiles = { ...object, properties: {
  ...pageProperties, files: { type: 'array', items: file, required: true },
} } as const
const plan = { ...object, properties: { pages: { type: 'array', items: page, required: true } } } as const
const manifest = { ...object, properties: {
  schemaVersion: { ...integer, const: 1 }, crs: text, dpi: integer, overview: { type: 'boolean', const: true, required: true },
  pages: { type: 'array', items: pageWithFiles, required: true },
} } as const
const planSchema = valueSchemaSpecToJsonSchema(plan)
const manifestSchema = valueSchemaSpecToJsonSchema(manifest)

/** Ordered atlas pages and their verified filenames, byte counts and SHA-256 digests. */
export type AtlasManifest = InferValue<typeof manifest>

function qc(): never {
  throw new CartographyError('OUTPUT_QC_FAILED', 'The checked atlas files differ from the planned pages or manifest.')
}

/**
 * @param ctx - Tool registry and Session sandbox policy.
 * @param config - Authorized PyQGIS deployment and per-call limits.
 */
export function apply(ctx: Context, config: Config): void {
  const session = createCartographySession(ctx, config)
  const { runtime } = session
  ctx.effect(() => {
    const stop = ctx.tools.register(defineTool({
      name: tool,
      description: 'Export a coverage-driven PyQGIS atlas with a linked index map and a verified file manifest.',
      parameters: {
        layers: { type: 'array', items: cartographyLayerSchema, required: true },
        spec: { ...atlasSpecSchema, required: true },
        output: { ...text, description: 'New runs/name directory.' },
      },
      output: {
        schema: { ...object, properties: { ...cartographyReceiptFields, manifest: { ...manifest, required: true } } },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute(args, exec) {
        return session.run(exec, async (signal) => {
          const { root, ...call } = session.authorize(exec)
          const { spec } = args
          const staged = stageCartographyLayers(args.layers, args.output, runtime.maxFileBytes)
          const request = { layers: staged.layers, spec, qgisPrefix: runtime.qgisPrefix,
            qgisVersion: runtime.qgisVersion, outputBytes: runtime.maxOutputBytes }
          const requestBytes = Buffer.byteLength(JSON.stringify({ ...request, operation: 'export' }))
          if (requestBytes > 64 * 1024) throw new CartographyError('INVALID_ATLAS', 'The atlas request exceeds 64 KiB.')
          const planInputs = staged.inputs.map(input => ({ ...input, exactBytes: true }))
          const sandbox = { root, worker, resources: cartographyLayerResources, inputs: planInputs,
            inputBytes: staged.inputBytes + requestBytes, python: runtime.python,
            memoryBytes: runtime.memoryBytes, outputBytes: runtime.maxOutputBytes }
          const planned = await runCartographyWorker(sandbox, { ...request, operation: 'plan' }, signal, (value, outputs, inputs) => {
            if (Object.keys(outputs).length || validateJsonSchemaValue(planSchema, value, '').length) return qc()
            const { pages } = value as InferValue<typeof plan>
            if (pages.length < 1 || pages.length > 24 || pages.some(({ pageIndex, featureId, pageName }, index) =>
              pageIndex !== index + 1 || !/^-?[0-9]{1,19}$/u.test(featureId) || !pageName.length || Array.from(pageName).length > 120)
              || new Set(pages.map(row => row.featureId)).size !== pages.length) return qc()
            return { pages, inputs }
          })
          session.authorize(exec)
          const files = planned.pages.flatMap(row => spec.formats.map(item => atlasFilename(row.pageIndex, item)))
          const inputs = staged.inputs.map((input) => {
            const frozen = planned.inputs[input.name]
            if (!frozen) return qc()
            return { ...input, sha256: frozen.sourceSha256 }
          })
          return await runCartographyWorker({
            ...sandbox, inputs, destination: { path: args.output, directory: true, files: [manifestName, ...files] },
          }, { ...request, operation: 'export' }, signal, (value, outputs, frozen) => {
            session.authorize(exec)
            if (inputs.some(input => frozen[input.name]?.sha256 !== planned.inputs[input.name]?.sha256)) {
              throw new CartographyError('INPUT_CHANGED', 'The frozen atlas data changed between planning and export.')
            }
            const product = outputs[manifestName]
            if (!product || !value || typeof value !== 'object' || !('manifest' in value) || typeof value.manifest !== 'string'
              || product.bytes !== Buffer.byteLength(value.manifest)
              || product.sha256 !== createHash('sha256').update(value.manifest).digest('hex')
              || Object.keys(outputs).length !== files.length + 1) return qc()
            let parsed: unknown
            try {
              parsed = JSON.parse(value.manifest)
            } catch (error) {
              throw new CartographyError('OUTPUT_QC_FAILED', 'The exported atlas manifest is invalid JSON.', { cause: error })
            }
            if (validateJsonSchemaValue(manifestSchema, parsed, '').length) return qc()
            const result = parsed as AtlasManifest
            if (result.pages.length !== planned.pages.length || result.dpi !== spec.page.dpi || result.crs !== spec.crs) return qc()
            for (const [index, row] of result.pages.entries()) {
              const expected = planned.pages[index]
              if (!expected || row.pageIndex !== expected.pageIndex || row.featureId !== expected.featureId
                || row.pageName !== expected.pageName || row.files.length !== spec.formats.length) return qc()
              for (const [i, entry] of row.files.entries()) {
                const checked = outputs[entry.file]
                if (entry.format !== spec.formats[i] || entry.file !== atlasFilename(row.pageIndex, entry.format)
                  || !checked || entry.bytes <= 0 || entry.bytes !== checked.bytes || entry.sha256 !== checked.sha256) return qc()
              }
            }
            return { manifest: result, ...cartographyReceipt({ ...call, tool, plugin: 'gis-map-atlas' },
              { path: args.output + '/' + manifestName, sha256: product.sha256, sizeBytes: product.bytes, mediaType: 'application/json' }, [
                ['pageCount', result.pages.length, 'pages', 'Coverage features in the verified atlas manifest'],
                ['exportCount', files.length, 'files', 'Exported page files checked against the manifest'],
                ['dpi', result.dpi, 'dpi', 'Layout resolution recorded in the manifest'],
                ['indexMap', result.overview, 'boolean', 'Each verified page extent is linked to the index map'],
                ['geoPdfCount', spec.formats.includes('geopdf') ? result.pages.length : 0, 'files', 'GeoPDF files with GDAL-readable georeferencing'],
              ]) }
          })
        })
      },
    }))
    return async () => {
      stop()
      await session.dispose()
    }
  })
}
