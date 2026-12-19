/** DatasetProfile fields consumed by the stat-regression adapter. */
import { z } from 'zod'

const token = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u)

/** Strict profile document accepted by the host and isolated worker. */
export const profileSpec = z.strictObject({
  variant: z.literal('gis-stat-regression'),
  python: z.literal('3'),
  limits: z.strictObject({ profileVersion: z.literal(1) }),
  settings: z.strictObject({
    responseName: z.union([z.literal(''), token]),
    fitFeatureNames: z.array(token).max(32),
    rasterResponseName: token, ratioName: token, numeratorBand: z.number().int().min(1).max(256),
    denominatorBand: z.number().int().min(1).max(256),
    maxConditionNumber: z.number().min(1).max(10000000000),
    minOneMinusLeverage: z.number().min(0.000001).max(1),
  }),
})
