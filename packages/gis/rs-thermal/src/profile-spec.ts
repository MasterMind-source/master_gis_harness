/** DatasetProfile fields consumed by the rs-thermal adapter. */
import { z } from 'zod'

/** Strict profile document accepted by the host and isolated worker. */
export const profileSpec = z.strictObject({
  variant: z.literal('gis-rs-thermal'),
  python: z.literal('3'),
  limits: z.strictObject({ profileVersion: z.literal(1) }),
  settings: z.strictObject({
    temperatureScale: z.number().positive().max(1), kelvinOffset: z.number().min(0).max(1000),
    uncertaintyScale: z.number().positive().max(1),
    quantity: z.enum(['surface-temperature', 'brightness-temperature', 'emissivity-corrected']),
    emissivity: z.number().min(0.1).max(1), k1: z.number().min(1).max(100000), k2: z.number().min(1).max(100000),
    wavelengthUm: z.number().min(3).max(20),
  }),
})
