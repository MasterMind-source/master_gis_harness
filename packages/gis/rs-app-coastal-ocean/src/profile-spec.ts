/** DatasetProfile data admitted by this application and its Python worker. */
import { z } from 'zod'
import builtin from './backend-profile.json' with { type: 'json' }

/** SHA-256 of the packaged backend-profile.json bytes. */
export const builtinProfileSha256 = '88f6c888db00324d74a8f42c5fd24ed170b9e6877206ee3c6892779844e7c755'

/** Runtime versions, dataset fields and bounded worker limits for this application. */
export const profileSpec = z.strictObject({
  variant: z.literal(builtin.variant),
  python: z.literal(builtin.python),
  algorithm: z.literal(builtin.algorithm),
  intervalMinutes: z.literal([1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60]),
  limits: z.strictObject({
    maxDeclarationBytes: z.number().int().min(1).max(builtin.limits.maxDeclarationBytes),
    maxInputBytes: z.number().int().min(1).max(builtin.limits.maxInputBytes),
    maxProductBytes: z.number().int().min(1).max(builtin.limits.maxProductBytes),
    maxRows: z.number().int().min(1).max(builtin.limits.maxRows),
    timeoutMs: z.number().int().min(1).max(builtin.limits.timeoutMs),
    cpuSeconds: z.number().int().min(1).max(builtin.limits.cpuSeconds),
    addressSpaceBytes: z.number().int().min(1).max(builtin.limits.addressSpaceBytes),
  }),
})
