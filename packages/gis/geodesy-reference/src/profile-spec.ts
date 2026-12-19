/** DatasetProfile fields consumed by the geodesy-reference adapter. */
import { z } from 'zod'

const token = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u)

/** Strict profile document accepted by the host and isolated worker. */
export const profileSpec = z.strictObject({
  variant: z.literal('gis-geodesy-reference'),
  python: z.literal('3'),
  limits: z.strictObject({ profileVersion: z.literal(1) }),
  settings: z.strictObject({
    model: token, grid: token, revision: token, frame: z.union([z.literal('NAD83(2011)'), token]),
    coordinateEpoch: z.number().min(1800).max(2200), verticalDatum: token,
    semiMajorAxisM: z.number().min(6000000).max(7000000), inverseFlattening: z.number().min(200).max(400),
    gridSha256: z.string().regex(/^[a-f0-9]{64}$/u),
    rows: z.number().int().min(7).max(100000), columns: z.number().int().min(7).max(100000),
    south: z.number().min(-90).max(90), westEastDegrees: z.number().min(0).max(360),
    stepLat: z.number().positive().max(10), stepLon: z.number().positive().max(10),
    geoidScale: z.number().min(-1).max(1), geoidOffsetM: z.number().min(-20).max(20),
  }),
})
