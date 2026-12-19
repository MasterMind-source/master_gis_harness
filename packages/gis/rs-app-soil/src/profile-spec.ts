/** DatasetProfile data admitted by this application and its Python worker. */
import { z } from 'zod'
import builtin from './backend-profile.json' with { type: 'json' }

/** SHA-256 of the packaged backend-profile.json bytes. */
export const builtinProfileSha256 = '1f9db99fcfc94896a2a54e87faf8f989f18ed05fb45ee66c47a7549e133f86ee'

/** Runtime versions, dataset fields and bounded worker limits for this application. */
export const profileSpec = z.strictObject({
  variant: z.literal(builtin.variant),
  gdal: z.literal(builtin.gdal),
  proj: z.literal(builtin.proj),
  python: z.literal(builtin.python),
  numpy: z.literal(builtin.numpy),
  projDatabaseSha256: z.literal(builtin.projDatabaseSha256),
  algorithm: z.literal(builtin.algorithm),
  layers: z.array(z.strictObject({
    depth: z.string().regex(/^[0-9]{1,2}-[0-9]{1,2}$/u), thicknessCm: z.number().int().min(1).max(28),
  })).length(3),
  limits: z.strictObject({
    maxDeclarationBytes: z.number().int().min(1).max(builtin.limits.maxDeclarationBytes),
    timeoutMs: z.number().int().min(1).max(builtin.limits.timeoutMs),
    cpuSeconds: z.number().int().min(1).max(builtin.limits.cpuSeconds),
    addressSpaceBytes: z.number().int().min(1).max(builtin.limits.addressSpaceBytes),
    gdalCacheBytes: z.number().int().min(1).max(builtin.limits.gdalCacheBytes),
    maxInputBytes: z.number().int().min(1).max(builtin.limits.maxInputBytes),
    maxRasterOutputBytes: z.number().int().min(1).max(builtin.limits.maxRasterOutputBytes),
    maxDimension: z.number().int().min(1).max(builtin.limits.maxDimension),
  }),
}).refine((profile) => {
  let top = 0
  for (const layer of profile.layers) {
    const bottom = top + layer.thicknessCm
    if (layer.depth !== String(top) + '-' + String(bottom)) return false
    top = bottom
  }
  return top === 30
})
