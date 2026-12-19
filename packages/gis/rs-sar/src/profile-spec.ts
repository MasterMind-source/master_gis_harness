/** DatasetProfile fields consumed by the rs-sar adapter. */
import { z } from 'zod'

/** Strict profile document accepted by the host and isolated worker. */
export const profileSpec = z.strictObject({
  variant: z.literal('gis-rs-sar'),
  python: z.literal('3'),
  limits: z.strictObject({ profileVersion: z.literal(1) }),
  settings: z.strictObject({
    platform: z.enum(['Sentinel-1A', 'Sentinel-1B', 'Sentinel-1C', 'Sentinel-1D']),
    polarization: z.enum(['VV', 'VH', 'HH', 'HV']), quantity: z.enum(['gamma0', 'sigma0', 'beta0']),
    minIncidenceDegrees: z.number().min(0).max(90), maxIncidenceDegrees: z.number().min(0).max(90),
    speckleRadius: z.number().int().min(0).max(2),
  }),
})
