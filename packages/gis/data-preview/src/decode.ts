/** Validation of the fixed renderer subprocess JSON. */
import { z } from 'zod'
const common = {
  image: z.string().max(699074).startsWith('data:image/png;base64,'),
  layers: z.array(z.object({ name: z.string().max(1024), crs: z.string().max(4096),
    featureCount: z.number().int().nonnegative().nullable() })).max(8),
  bbox: z.array(z.number()).length(4).optional(), dimensions: z.array(z.number().int().positive()).length(2).optional(),
  renderedFeatures: z.number().int().min(0).max(2000).optional(), vertices: z.number().int().min(0).max(40000).optional(),
}
const render = z.discriminatedUnion('format', [
  z.object({ ...common, format: z.enum(['PNG', 'JPEG', 'GPKG']) }),
  z.object({
    ...common, format: z.literal('GeoTIFF'), bandCount: z.number().int().min(1).max(32),
    crs: z.string().max(16384).nullable(), resolution: z.array(z.number().nonnegative()).length(2).nullable(),
    noData: z.union([z.number(), z.enum(['nan', 'inf', '-inf'])]).nullable(),
    range: z.array(z.number()).length(2), scienceStatus: z.literal('EXPLORATORY_ONLY'),
    display: z.literal('first-band-nearest-sampled-finite-range-grayscale'),
    maskType: z.enum(['all-valid', 'nodata', 'alpha', 'per-dataset', 'per-band']),
  }),
])
/** @param text - capped renderer stdout. @returns validated thumbnail fields. */
export function decodeRender(text: string) {
  const raw: unknown = JSON.parse(text)
  if (typeof raw === 'object' && raw !== null && 'error' in raw && typeof raw.error === 'string') {
    throw Object.assign(new Error('Renderer refused input'), { code: raw.error })
  }
  return render.parse(raw)
}
