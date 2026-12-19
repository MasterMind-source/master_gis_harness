/** DatasetProfile data admitted by this application and its Python worker. */
import { z } from 'zod'
import builtin from './backend-profile.json' with { type: 'json' }

const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const https = z.string().regex(/^https:\/\/[A-Za-z0-9][A-Za-z0-9.-]*\/[A-Za-z0-9/_.%-]*$/u).max(400)
const label = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ,./&()_-]{0,399}$/u)

/** SHA-256 of the packaged backend-profile.json bytes. */
export const builtinProfileSha256 = 'eec64e214372600edf10d4d537d0efe73fe3cdb57a36c24b57e2f7783a72882c'

/** Runtime versions, dataset fields and bounded worker limits for this application. */
export const profileSpec = z.strictObject({
  variant: z.literal(builtin.variant),
  python: z.literal(builtin.python),
  gdal: z.literal(builtin.gdal),
  proj: z.literal(builtin.proj),
  geos: z.literal(builtin.geos),
  projDatabaseSha256: z.literal(builtin.projDatabaseSha256),
  crs: z.string().regex(/^EPSG:[1-9][0-9]{3,5}$/u),
  database: z.string().regex(/^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/){0,5}[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.gdb$/u),
  source: z.strictObject({
    version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u),
    sha256: digest, bytes: z.number().int().positive().max(builtin.limits.maxInputBytes),
    url: https, catalog: https, attribution: label, rights: label,
    terms: https,
  }),
  fires: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/u), z.strictObject({
    layer: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/u),
    year: z.number().int().min(1984).max(2100),
    featureCount: z.number().int().positive().max(builtin.limits.maxFeatures),
  })),
  featureToleranceM2: z.number().positive().max(builtin.featureToleranceM2),
  maxAreaM2: z.number().positive().max(builtin.maxAreaM2),
  limits: z.strictObject({
    timeoutMs: z.number().int().min(1).max(builtin.limits.timeoutMs),
    cpuSeconds: z.number().int().min(1).max(builtin.limits.cpuSeconds),
    addressSpaceBytes: z.number().int().min(1).max(builtin.limits.addressSpaceBytes),
    gdalCacheBytes: z.number().int().min(1).max(builtin.limits.gdalCacheBytes),
    maxInputBytes: z.number().int().min(1).max(builtin.limits.maxInputBytes),
    maxGdbBytes: z.number().int().min(1).max(builtin.limits.maxGdbBytes),
    maxGdbFiles: z.number().int().min(1).max(builtin.limits.maxGdbFiles),
    maxReplyBytes: z.number().int().min(1).max(builtin.limits.maxReplyBytes),
    maxFeatures: z.number().int().min(1).max(builtin.limits.maxFeatures),
    maxVertices: z.number().int().min(1).max(builtin.limits.maxVertices),
  }),
}).refine(profile => Object.keys(profile.fires).length > 0)
