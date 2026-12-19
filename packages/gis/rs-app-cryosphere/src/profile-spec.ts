/** DatasetProfile data admitted by this application and its Python worker. */
import { z } from 'zod'
import builtin from './backend-profile.json' with { type: 'json' }

/** SHA-256 of the packaged backend-profile.json bytes. */
export const builtinProfileSha256 = 'bd2559535b725ba8851b8091d5de5cd85baeb7a197c760596d8fcee6792cd25a'

/** Runtime versions, dataset fields and bounded worker limits for this application. */
export const profileSpec = z.strictObject({
  variant: z.literal(builtin.variant),
  gdal: z.literal(builtin.gdal),
  proj: z.literal(builtin.proj),
  python: z.literal(builtin.python),
  projDatabaseSha256: z.literal(builtin.projDatabaseSha256),
  algorithm: z.literal(builtin.algorithm),
  grid: z.strictObject({
    id: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/u),
    width: z.number().int().positive().max(builtin.grid.width), height: z.number().int().positive().max(builtin.grid.height),
    affine: z.tuple([z.number().min(-20000000).max(20000000), z.literal(4000), z.literal(0),
      z.number().min(-20000000).max(20000000), z.literal(0), z.literal(-4000)]),
    crsWkt: z.literal(builtin.grid.crsWkt), crsWktSha256: z.literal(builtin.grid.crsWktSha256),
  }),
  limits: z.strictObject({
    maxDeclarationBytes: z.number().int().min(1).max(builtin.limits.maxDeclarationBytes),
    maxInputBytes: z.number().int().min(1).max(builtin.limits.maxInputBytes),
    maxUnpackedBytes: z.number().int().min(1).max(builtin.limits.maxUnpackedBytes),
    maxDays: z.number().int().min(1).max(builtin.limits.maxDays),
    maxProductBytes: z.number().int().min(1).max(builtin.limits.maxProductBytes),
    timeoutMs: z.number().int().min(1).max(builtin.limits.timeoutMs),
    cpuSeconds: z.number().int().min(1).max(builtin.limits.cpuSeconds),
    addressSpaceBytes: z.number().int().min(1).max(builtin.limits.addressSpaceBytes),
    gdalCacheBytes: z.number().int().min(1).max(builtin.limits.gdalCacheBytes),
  }),
})
