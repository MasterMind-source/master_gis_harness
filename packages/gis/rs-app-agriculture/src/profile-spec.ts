/** DatasetProfile data admitted by this application and its Python worker. */
import { z } from 'zod'
import builtin from './backend-profile.json' with { type: 'json' }

/** SHA-256 of the packaged backend-profile.json bytes. */
export const builtinProfileSha256 = 'f2c2f902abfa8da29fcd75459cb1ee795ed60a33b2cac5504b82ada5183eb61a'

/** Runtime versions, dataset fields and bounded worker limits for this application. */
export const profileSpec = z.strictObject({
  variant: z.literal(builtin.variant),
  python: z.literal(builtin.python),
  algorithm: z.literal(builtin.algorithm),
  states: z.record(z.string().regex(/^[A-Z]{2}$/u), z.string().regex(/^[A-Za-z][A-Za-z ]{0,39}$/u)),
  limits: z.strictObject({
    maxDeclarationBytes: z.number().int().min(1).max(builtin.limits.maxDeclarationBytes),
    maxInputBytes: z.number().int().min(1).max(builtin.limits.maxInputBytes),
    maxTableBytes: z.number().int().min(1).max(builtin.limits.maxTableBytes),
    maxReports: z.number().int().min(2).max(builtin.limits.maxReports),
    timeoutMs: z.number().int().min(1).max(builtin.limits.timeoutMs),
    cpuSeconds: z.number().int().min(1).max(builtin.limits.cpuSeconds),
    addressSpaceBytes: z.number().int().min(1).max(builtin.limits.addressSpaceBytes),
  }),
}).refine(profile => Object.keys(profile.states).length > 0)
