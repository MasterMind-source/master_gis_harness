/** Validation of the fixed renderer subprocess JSON. */
import { z } from 'zod'
const render = z.object({
  format: z.enum(['PNG', 'JPEG', 'GPKG', 'GeoTIFF']), image: z.string().max(699074).startsWith('data:image/png;base64,'),
  layers: z.array(z.object({ name: z.string().max(1024), crs: z.string().max(4096),
    featureCount: z.number().int().nonnegative().nullable() })).max(8),
  bbox: z.array(z.number()).length(4).optional(), dimensions: z.array(z.number().int().positive()).length(2).optional(),
  renderedFeatures: z.number().int().min(0).max(2000).optional(), vertices: z.number().int().min(0).max(40000).optional(),
})
/** @param text - capped renderer stdout. @returns validated thumbnail fields. */
export function decodeRender(text: string) {
  const raw: unknown = JSON.parse(text)
  if (typeof raw === 'object' && raw !== null && 'error' in raw && typeof raw.error === 'string') {
    throw Object.assign(new Error('Renderer refused input'), { code: raw.error })
  }
  return render.parse(raw)
}
