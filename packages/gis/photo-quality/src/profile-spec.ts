/** DatasetProfile fields consumed by the photo-quality adapter. */
import { z } from 'zod'

/** Strict profile document accepted by the host and isolated worker. */
export const profileSpec = z.strictObject({
  variant: z.literal('gis-photo-quality'),
  python: z.literal('3'),
  limits: z.strictObject({ profileVersion: z.literal(1) }),
  settings: z.strictObject({
    maxQuaternionNormError: z.number().positive().max(0.000001),
    maxTranslation: z.number().positive().max(1000000),
    minRegistrationFraction: z.number().min(0).max(1),
    maxPrincipalPointOffsetFraction: z.number().min(0).max(0.5),
  }),
})
