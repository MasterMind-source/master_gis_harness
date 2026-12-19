/** DatasetProfile data admitted by this application and its Python worker. */
import { z } from 'zod'
import builtin from './backend-profile.json' with { type: 'json' }

/** SHA-256 of the packaged backend-profile.json bytes. */
export const builtinProfileSha256 = '64bffca992f2ed8167477f4c3fa983cb467c214cd4393ac412afb593e18136be'

/** Runtime versions, dataset fields and bounded worker limits for this application. */
export const profileSpec = z.strictObject({
  variant: z.literal(builtin.variant),
  python: z.literal(builtin.python),
  minAod: z.number().min(-10).max(0),
  maxAod: z.number().min(1).max(100),
  missingAod: z.number().min(-1000000).max(-11),
  limits: z.strictObject({
    timeoutMs: z.number().int().min(1).max(builtin.limits.timeoutMs),
    cpuSeconds: z.number().int().min(1).max(builtin.limits.cpuSeconds),
    addressSpaceBytes: z.number().int().min(1).max(builtin.limits.addressSpaceBytes),
    maxInputBytes: z.number().int().min(1).max(builtin.limits.maxInputBytes),
    maxRecords: z.number().int().min(1).max(builtin.limits.maxRecords),
    maxDailyRecords: z.number().int().min(1).max(builtin.limits.maxDailyRecords),
    maxReplyBytes: z.number().int().min(1).max(builtin.limits.maxReplyBytes),
  }),
})
