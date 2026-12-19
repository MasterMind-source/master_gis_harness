/** DatasetProfile data admitted by this application and its Python worker. */
import { z } from 'zod'
import builtin from './backend-profile.json' with { type: 'json' }

const decimal = z.string().regex(/^-?(?:0|[1-9][0-9]{0,3})(?:\.[0-9]{1,6})?$/u)

/** SHA-256 of the packaged backend-profile.json bytes. */
export const builtinProfileSha256 = '970964b24ecce4767e3d34b27361e06eb092c1a5af826e09005e0728d4ab0468'

/** Runtime versions, dataset fields and bounded worker limits for this application. */
export const profileSpec = z.strictObject({
  variant: z.literal(builtin.variant),
  python: z.literal(builtin.python),
  algorithm: z.literal(builtin.algorithm),
  model: z.strictObject({
    doi: z.string().regex(/^10\.[0-9]{4,9}\/[A-Za-z0-9._-]{1,95}$/u),
    wavelengthNm: z.tuple([z.number().int().min(600).max(700), z.number().int().min(701).max(900)]),
    slope: decimal, intercept: decimal, roundingPlaces: z.literal(builtin.model.roundingPlaces),
  }),
  limits: z.strictObject({
    maxDeclarationBytes: z.number().int().min(1).max(builtin.limits.maxDeclarationBytes),
    maxInputBytes: z.number().int().min(1).max(builtin.limits.maxInputBytes),
    maxTableBytes: z.number().int().min(1).max(builtin.limits.maxTableBytes),
    maxRows: z.number().int().min(1).max(builtin.limits.maxRows),
    timeoutMs: z.number().int().min(1).max(builtin.limits.timeoutMs),
    cpuSeconds: z.number().int().min(1).max(builtin.limits.cpuSeconds),
    addressSpaceBytes: z.number().int().min(1).max(builtin.limits.addressSpaceBytes),
  }),
})
