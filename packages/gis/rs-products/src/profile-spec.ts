/** DatasetProfile fields consumed by the rs-products adapter. */
import { z } from 'zod'

const token = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u)

/** Strict profile document accepted by the host and isolated worker. */
export const profileSpec = z.strictObject({
  variant: z.literal('gis-rs-products'),
  python: z.literal('3'),
  limits: z.strictObject({ profileVersion: z.literal(1) }),
  settings: z.strictObject({
    platform: z.enum(['LANDSAT_8', 'LANDSAT_9']),
    reflectanceScale: z.number().positive().max(1), reflectanceOffset: z.number().min(-10).max(10),
    temperatureBand: z.number().int().min(1).max(99),
    temperatureScale: z.number().positive().max(1), temperatureOffset: z.number().min(0).max(1000),
    reflectance: z.array(z.strictObject({
      band: z.number().int().min(1).max(99), role: token,
      minWavelengthUm: z.number().positive().max(25), maxWavelengthUm: z.number().positive().max(25),
    })).min(1).max(32),
  }),
})
