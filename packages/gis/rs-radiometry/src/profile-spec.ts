/** DatasetProfile fields consumed by the rs-radiometry adapter. */
import { z } from 'zod'

/** Strict profile document accepted by the host and isolated worker. */
export const profileSpec = z.strictObject({
  variant: z.literal('gis-rs-radiometry'),
  python: z.literal('3'),
  limits: z.strictObject({ profileVersion: z.literal(1) }),
  settings: z.strictObject({
    bands: z.array(z.number().int().min(1).max(7)).min(1).max(7),
    gain: z.number().positive().max(1), offset: z.number().min(-10).max(10),
    calibration: z.enum(['reflectance', 'radiance']),
    irradiance: z.number().min(1).max(10000), earthSunDistanceAu: z.number().min(0.9).max(1.1),
  }),
})
