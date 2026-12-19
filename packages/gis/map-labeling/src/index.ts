/** Joint PyQGIS label placement and portable QML export. @module */
import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import { CartographyError, cartographyReceipt, cartographyReceiptFields } from '@deepseek-ai/dsh-gis-map-styling'
import { defineTool, validateJsonSchemaValue, valueSchemaSpecToJsonSchema, type InferValue } from '@deepseek-ai/dsh-tools'
import { fileURLToPath } from 'node:url'
import {
  cartographyLayerResources, createCartographySession, runCartographyWorker, stageCartographyLayers,
  type CartographyJobConfig,
} from './cartography-session.ts'
import { labelingLayerSchema, labelPreviewSchema } from './spec.ts'

export { cartographyLayerResources, cartographyLayerSchema,
  createCartographySession, runCartographyWorker, stageCartographyLayers } from './cartography-session.ts'
export type { CartographyJobConfig, CartographyLayer } from './cartography-session.ts'
export { labelingLayerSchema, labelPreviewSchema, labelStyleSchema } from './spec.ts'
export type { LabelingLayer, LabelPreview, LabelStyle } from './spec.ts'

/** Cordis name for the canonical labeling plugin. */
export const name = 'dsh-gis-map-labeling'
/** Providers required for authorized Session tool registration. */
export const inject = ['tools', 'sandboxPolicy']
/** Required settings for a job that publishes files to a writable Session workspace. */
export const cartographyJobConfig: z<CartographyJobConfig> = z.object({
  python: z.string().required(),
  trustedRoots: z.array(z.string()).required(),
  qgisPrefix: z.string().required(),
  qgisVersion: z.string().required(),
  maxFileBytes: z.number().required(),
  maxOutputBytes: z.number().required(),
  memoryBytes: z.number().required(),
  timeoutMs: z.number().required(),
})

/** Deployment settings for the offscreen labeling worker. */
export const Config: typeof cartographyJobConfig = cartographyJobConfig

const tool = 'map.labeling.render'
const worker = fileURLToPath(new URL('./label_worker.py', import.meta.url))
const png = 'labels.png'
const integer = { type: 'integer', required: true } as const
const text = { type: 'string', required: true } as const
const object = { type: 'object', additionalProperties: false } as const
const facts = { width: integer, height: integer, placedCount: integer, unplacedCount: integer,
  overlapCount: { ...integer, const: 0 }, layerCount: integer } as const
const reply = { ...object, properties: facts } as const
const replySchema = valueSchemaSpecToJsonSchema(reply)

/**
 * @param ctx - Tool registry and Session sandbox policy.
 * @param config - Authorized PyQGIS deployment and per-call limits.
 */
export function apply(ctx: Context, config: CartographyJobConfig): void {
  const session = createCartographySession(ctx, config)
  const { runtime } = session
  ctx.effect(() => {
    const stop = ctx.tools.register(defineTool({
      name: tool,
      description: 'Place point, line and polygon labels together in PyQGIS. Export a checked PNG and reusable labeling QML.',
      parameters: {
        layers: { type: 'array', items: labelingLayerSchema, required: true },
        preview: labelPreviewSchema,
        output: { ...text, description: 'New runs/name directory.' },
      },
      output: {
        schema: { ...object, properties: {
          ...cartographyReceiptFields, ...facts,
          qmlFiles: { type: 'array', required: true, items: { ...object, properties: {
            layerId: text, path: text, sha256: text, sizeBytes: integer,
          } } },
        } },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute(args, exec) {
        return session.run(exec, async (signal) => {
          const { root, ...call } = session.authorize(exec)
          const staged = stageCartographyLayers(args.layers, args.output, runtime.maxFileBytes)
          const request = { layers: staged.layers, preview: args.preview,
            qgisPrefix: runtime.qgisPrefix, qgisVersion: runtime.qgisVersion }
          const requestBytes = Buffer.byteLength(JSON.stringify(request))
          if (requestBytes > 64 * 1024) throw new CartographyError('INVALID_LABELING', 'The label request exceeds 64 KiB.')
          const files = args.layers.map(layer => 'labels-' + layer.id + '.qml')
          return await runCartographyWorker({
            root, worker, resources: cartographyLayerResources, inputs: staged.inputs,
            inputBytes: staged.inputBytes + requestBytes, python: runtime.python,
            memoryBytes: runtime.memoryBytes, outputBytes: runtime.maxOutputBytes,
            destination: { path: args.output, directory: true, files: [png, ...files] },
          }, request, signal, (value, outputs) => {
            session.authorize(exec)
            const image = outputs[png]
            if (!image || Object.keys(outputs).length !== files.length + 1
              || validateJsonSchemaValue(replySchema, value, '').length) {
              throw new CartographyError('OUTPUT_QC_FAILED', 'Expected a verified preview and one QML per layer.')
            }
            const result = value as InferValue<typeof reply>
            if (result.width !== args.preview.width || result.height !== args.preview.height
              || result.layerCount !== args.layers.length || result.placedCount < 0 || result.unplacedCount < 0) {
              throw new CartographyError('OUTPUT_QC_FAILED', 'The verified placement facts differ from the preview request.')
            }
            const qmlFiles = args.layers.map(({ id }) => {
              const filename = 'labels-' + id + '.qml'
              const record = outputs[filename]
              if (!record || record.bytes <= 0) throw new CartographyError('OUTPUT_QC_FAILED', 'A verified labeling QML is missing.')
              return { layerId: id, path: args.output + '/' + filename, sha256: record.sha256, sizeBytes: record.bytes }
            })
            return { ...result, qmlFiles, ...cartographyReceipt({ ...call, tool, plugin: 'gis-map-labeling' },
              { path: args.output + '/' + png, sha256: image.sha256, sizeBytes: image.bytes, mediaType: 'image/png' }, [
                ['width', result.width, 'px', 'Decoded labeling preview width'],
                ['height', result.height, 'px', 'Decoded labeling preview height'],
                ['placedCount', result.placedCount, 'labels', 'Labels placed by the native engine in the preview'],
                ['unplacedCount', result.unplacedCount, 'labels', 'Labels rejected by the native engine in the preview'],
                ['overlapCount', 0, 'pairs', 'Intersecting placed label footprints in the preview'],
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
