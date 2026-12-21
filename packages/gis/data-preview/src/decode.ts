/** Validation of the fixed renderer subprocess JSON. */
import { z } from 'zod'
const common = {
  image: z.string().max(699074).startsWith('data:image/png;base64,'),
  layers: z.array(z.object({ name: z.string().max(1024), crs: z.string().max(4096),
    featureCount: z.number().int().nonnegative().nullable() })).max(8),
  bbox: z.array(z.number()).length(4).optional(), dimensions: z.array(z.number().int().positive()).length(2).optional(),
  renderedFeatures: z.number().int().min(0).max(2000).optional(), vertices: z.number().int().min(0).max(40000).optional(),
}
const primitive = z.union([z.string().max(256), z.number(), z.boolean(), z.null()])
const point = z.array(z.number()).length(2)
const shape = z.object({ kind: z.enum(['point', 'line', 'polygon']), paths: z.array(z.array(point).max(40000)).max(40000) }).strict()
const feature = z.object({ id: z.string().max(128), shapes: z.array(shape).max(40000),
  properties: z.record(z.string().max(128), primitive) }).strict()
const vectorMap = z.object({ crs: z.string().min(1).max(16384), layers: z.array(z.object({
  name: z.string().max(1024), features: z.array(feature).max(2000),
}).strict()).max(8) }).strict()
const render = z.discriminatedUnion('format', [
  z.object({ ...common, format: z.enum(['PNG', 'JPEG']) }),
  z.object({ ...common, format: z.literal('GPKG'), map: vectorMap.optional() }),
  z.object({
    ...common, format: z.literal('GeoTIFF'), bandCount: z.number().int().min(1).max(32),
    crs: z.string().max(16384).nullable(), resolution: z.array(z.number().nonnegative()).length(2).nullable(),
    noData: z.union([z.number(), z.enum(['nan', 'inf', '-inf'])]).nullable(),
    range: z.array(z.number()).length(2), scienceStatus: z.literal('EXPLORATORY_ONLY'),
    display: z.literal('first-band-nearest-sampled-finite-range-grayscale'), verticalDatum: z.string().max(128).optional(),
    maskType: z.enum(['all-valid', 'nodata', 'alpha', 'per-dataset', 'per-band']),
  }),
])
/**
 * Decode the renderer response and throw on refusal or invalid output.
 * @param text - capped renderer stdout.
 * @returns validated thumbnail fields.
 */
export function decodeRender(text: string): z.infer<typeof render> {
  const raw: unknown = JSON.parse(text)
  if (typeof raw === 'object' && raw !== null && 'error' in raw && typeof raw.error === 'string') {
    throw Object.assign(new Error('Renderer refused input'), { code: raw.error })
  }
  return render.parse(raw)
}
