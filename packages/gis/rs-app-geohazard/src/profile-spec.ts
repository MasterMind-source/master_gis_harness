/** DatasetProfile data admitted by this application and its Python worker. */
import { z } from 'zod'
import builtin from './backend-profile.json' with { type: 'json' }

const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const https = z.string().regex(/^https:\/\/[A-Za-z0-9][A-Za-z0-9.-]*\/[A-Za-z0-9/_.%-]*$/u).max(400)
const label = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ,./&()_-]{0,399}$/u)

/** SHA-256 of the packaged backend-profile.json bytes. */
export const builtinProfileSha256 = 'eb9a6b076de775ce91c9044bc09176454431b724c2e8f4f00c0733f38b6607a6'

/** Runtime versions, dataset fields and bounded worker limits for this application. */
export const profileSpec = z.strictObject({
  variant: z.literal(builtin.variant),
  python: z.literal(builtin.python),
  source: z.strictObject({
    version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u),
    sha256: digest, bytes: z.number().int().positive().max(builtin.limits.maxInputBytes),
    url: https, catalog: https, attribution: label, rights: label,
    rows: z.number().int().positive().max(builtin.limits.maxRecords), crs: z.literal(builtin.source.crs),
  }),
  limits: z.strictObject({
    timeoutMs: z.number().int().min(1).max(builtin.limits.timeoutMs),
    cpuSeconds: z.number().int().min(1).max(builtin.limits.cpuSeconds),
    addressSpaceBytes: z.number().int().min(1).max(builtin.limits.addressSpaceBytes),
    maxInputBytes: z.number().int().min(1).max(builtin.limits.maxInputBytes),
    maxReplyBytes: z.number().int().min(1).max(builtin.limits.maxReplyBytes),
    maxResultBytes: z.number().int().min(1).max(builtin.limits.maxResultBytes),
    maxRecords: z.number().int().min(1).max(builtin.limits.maxRecords),
    maxFieldChars: z.number().int().min(1).max(builtin.limits.maxFieldChars),
  }),
})
