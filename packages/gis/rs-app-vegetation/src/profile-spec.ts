/** DatasetProfile data admitted by this application and its Python worker. */
import { z } from 'zod'
import builtin from './backend-profile.json' with { type: 'json' }

/** SHA-256 of the packaged backend-profile.json bytes. */
export const builtinProfileSha256 = '00b6588e88dafc5907fec1503d2ec4f9dba55d8d73d04aa47a148dc033d829c9'

/** Runtime versions, dataset fields and bounded worker limits for this application. */
export const profileSpec = z.strictObject({
  variant: z.literal(builtin.variant),
  gdal: z.literal(builtin.gdal),
  proj: z.literal(builtin.proj),
  python: z.literal(builtin.python),
  numpy: z.literal(builtin.numpy),
  projDatabaseSha256: z.literal(builtin.projDatabaseSha256),
  algorithm: z.literal(builtin.algorithm),
  minThreshold: z.number().min(-1).max(1).optional(),
  maxThreshold: z.number().min(-1).max(1).optional(),
  limits: z.strictObject({
    maxRasterBytes: z.number().int().min(1).max(builtin.limits.maxRasterBytes),
    maxDeclarationBytes: z.number().int().min(1).max(builtin.limits.maxDeclarationBytes),
    maxDimension: z.number().int().min(1).max(builtin.limits.maxDimension),
    maxPixels: z.number().int().min(1).max(builtin.limits.maxPixels),
    maxRasterOutputBytes: z.number().int().min(1).max(builtin.limits.maxRasterOutputBytes),
    timeoutMs: z.number().int().min(1).max(builtin.limits.timeoutMs),
    cpuSeconds: z.number().int().min(1).max(builtin.limits.cpuSeconds),
    addressSpaceBytes: z.number().int().min(1).max(builtin.limits.addressSpaceBytes),
    gdalCacheBytes: z.number().int().min(1).max(builtin.limits.gdalCacheBytes),
  }),
}).refine(profile => (profile.minThreshold ?? -1) <= (profile.maxThreshold ?? 1))
