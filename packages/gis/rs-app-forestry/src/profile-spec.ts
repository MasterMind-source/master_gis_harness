/** DatasetProfile data admitted by this application and its Python worker. */
import { z } from 'zod'
import builtin from './backend-profile.json' with { type: 'json' }

/** SHA-256 of the packaged backend-profile.json bytes. */
export const builtinProfileSha256 = 'df00e0eef49c757ed89c705bd6bf22ea7165fa82b8f34d1b830ee806531b3f0b'

/** Runtime versions, dataset fields and bounded worker limits for this application. */
export const profileSpec = z.strictObject({
  variant: z.literal(builtin.variant),
  gdal: z.literal(builtin.gdal),
  proj: z.literal(builtin.proj),
  python: z.literal(builtin.python),
  numpy: z.literal(builtin.numpy),
  projDatabaseSha256: z.literal(builtin.projDatabaseSha256),
  algorithm: z.literal(builtin.algorithm),
  minThresholdCm: z.number().int().min(200).max(10000).optional(),
  maxThresholdCm: z.number().int().min(200).max(10000).optional(),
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
}).refine(profile => (profile.minThresholdCm ?? 200) <= (profile.maxThresholdCm ?? 10000))
