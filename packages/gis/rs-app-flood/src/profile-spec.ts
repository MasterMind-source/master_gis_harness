/** DatasetProfile data admitted by this application and its Python worker. */
import { z } from 'zod'
import builtin from './backend-profile.json' with { type: 'json' }

/** SHA-256 of the packaged backend-profile.json bytes. */
export const builtinProfileSha256 = '979701555f132ee69c2d8f5aa865090abbcb943a2810d12b96d56fdff61eb7ef'

/** Runtime versions, dataset fields and bounded worker limits for this application. */
export const profileSpec = z.strictObject({
  variant: z.literal(builtin.variant),
  python: z.literal(builtin.python),
  gdal: z.literal(builtin.gdal),
  proj: z.literal(builtin.proj),
  geos: z.literal(builtin.geos),
  projDatabaseSha256: z.literal(builtin.projDatabaseSha256),
  crs: z.literal(builtin.crs),
  axisTag: z.literal(builtin.axisTag),
  sourceScale: z.number().int().positive().max(builtin.sourceScale),
  maxAreaUnits: z.number().int().positive().max(builtin.maxAreaUnits),
  limits: z.strictObject({
    timeoutMs: z.number().int().min(1).max(builtin.limits.timeoutMs),
    cpuSeconds: z.number().int().min(1).max(builtin.limits.cpuSeconds),
    addressSpaceBytes: z.number().int().min(1).max(builtin.limits.addressSpaceBytes),
    gdalCacheBytes: z.number().int().min(1).max(builtin.limits.gdalCacheBytes),
    maxInputBytes: z.number().int().min(1).max(builtin.limits.maxInputBytes),
    maxReplyBytes: z.number().int().min(1).max(builtin.limits.maxReplyBytes),
    maxFeatures: z.number().int().min(1).max(builtin.limits.maxFeatures),
    maxVertices: z.number().int().min(1).max(builtin.limits.maxVertices),
  }),
})
