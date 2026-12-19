/** DatasetProfile data admitted by this application and its Python worker. */
import { z } from 'zod'
import builtin from './backend-profile.json' with { type: 'json' }

/** SHA-256 of the packaged backend-profile.json bytes. */
export const builtinProfileSha256 = 'c5a90086c1126829f309478285874396bf83aed34279cb95dfcf167293e16dd3'

/** Runtime versions, dataset fields and bounded worker limits for this application. */
export const profileSpec = z.strictObject({
  variant: z.literal(builtin.variant),
  python: z.literal(builtin.python),
  algorithm: z.literal(builtin.algorithm),
  minQualityPercentFloor: z.number().int().min(0).max(100).optional(),
  limits: z.strictObject({
    maxDeclarationBytes: z.number().int().min(1).max(builtin.limits.maxDeclarationBytes),
    maxInputBytes: z.number().int().min(1).max(builtin.limits.maxInputBytes),
    maxTableBytes: z.number().int().min(1).max(builtin.limits.maxTableBytes),
    maxRows: z.number().int().min(1).max(builtin.limits.maxRows),
    maxDays: z.number().int().min(1).max(builtin.limits.maxDays),
    timeoutMs: z.number().int().min(1).max(builtin.limits.timeoutMs),
    cpuSeconds: z.number().int().min(1).max(builtin.limits.cpuSeconds),
    addressSpaceBytes: z.number().int().min(1).max(builtin.limits.addressSpaceBytes),
  }),
})
