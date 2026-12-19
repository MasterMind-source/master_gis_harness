/** DatasetProfile data admitted by this application and its Python worker. */
import { z } from 'zod'
import builtin from './backend-profile.json' with { type: 'json' }

/** SHA-256 of the packaged backend-profile.json bytes. */
export const builtinProfileSha256 = 'b542726cacec9c3d8f84fe41a6cc857d7b77df4a4011a97c237c2986c865b097'

/** Runtime versions, dataset fields and bounded worker limits for this application. */
export const profileSpec = z.strictObject({
  variant: z.literal(builtin.variant),
  python: z.literal(builtin.python),
  gdal: z.literal(builtin.gdal),
  proj: z.literal(builtin.proj),
  projDatabaseSha256: z.literal(builtin.projDatabaseSha256),
  crs: z.literal(builtin.crs),
  resolutionM: z.number().int().min(30).max(1000),
  maxCellM2: z.number().int().min(1).max(1000000),
  nodata: z.number().int().min(1000001).max(4294967295),
  limits: z.strictObject({
    timeoutMs: z.number().int().min(1).max(builtin.limits.timeoutMs),
    cpuSeconds: z.number().int().min(1).max(builtin.limits.cpuSeconds),
    addressSpaceBytes: z.number().int().min(1).max(builtin.limits.addressSpaceBytes),
    gdalCacheBytes: z.number().int().min(1).max(builtin.limits.gdalCacheBytes),
    maxInputBytes: z.number().int().min(1).max(builtin.limits.maxInputBytes),
    maxProductBytes: z.number().int().min(1).max(builtin.limits.maxProductBytes),
    maxTileSide: z.number().int().min(1).max(builtin.limits.maxTileSide),
    maxWindowCells: z.number().int().min(1).max(builtin.limits.maxWindowCells),
  }),
}).refine(profile => profile.maxCellM2 === profile.resolutionM ** 2)
