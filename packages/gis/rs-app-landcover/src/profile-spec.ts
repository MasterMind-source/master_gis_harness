/** DatasetProfile data admitted by this application and its Python worker. */
import { z } from 'zod'
import builtin from './backend-profile.json' with { type: 'json' }

/** SHA-256 of the packaged backend-profile.json bytes. */
export const builtinProfileSha256 = '72a0a502e0a1f6e043f29195c0341cc7832840d7b345b95aa3c72d661959a588'

/** Runtime versions, dataset fields and bounded worker limits for this application. */
export const profileSpec = z.strictObject({
  variant: z.literal(builtin.variant),
  gdal: z.literal(builtin.gdal),
  proj: z.literal(builtin.proj),
  python: z.literal(builtin.python),
  numpy: z.literal(builtin.numpy),
  projDatabaseSha256: z.literal(builtin.projDatabaseSha256),
  algorithm: z.literal(builtin.algorithm),
  legend: z.array(z.strictObject({
    id: z.number().int().min(1).max(254), label: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/u),
    sourceCodes: z.array(z.number().int().min(1).max(100)).min(1).max(3),
  })).min(1).max(11),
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
  const codes = profile.legend.flatMap(item => item.sourceCodes)
  const supported = builtin.legend.flatMap(item => item.sourceCodes)
  return profile.legend.every((item, index) => item.id === index + 1)
    && new Set(profile.legend.map(item => item.label)).size === profile.legend.length
    && new Set(codes).size === supported.length && codes.length === supported.length
    && codes.every(code => supported.includes(code))
})
