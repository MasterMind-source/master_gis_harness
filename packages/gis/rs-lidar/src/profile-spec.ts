/** DatasetProfile fields consumed by the rs-lidar adapter. */
import { z } from 'zod'

/** Strict profile document accepted by the host and isolated worker. */
export const profileSpec = z.strictObject({
  variant: z.literal('gis-rs-lidar'),
  python: z.literal('3'),
  limits: z.strictObject({ profileVersion: z.literal(1) }),
  settings: z.strictObject({
    goodStaleReturnFlag: z.number().int().min(0).max(255),
    goodDegradeFlag: z.number().int().min(0).max(127),
    minSamples: z.number().int().min(2).max(1024),
    maxAbsAdc: z.number().positive().max(100000000),
    minTerrainHeightM: z.number().min(-1000).max(15000), maxTerrainHeightM: z.number().min(-1000).max(15000),
    minCanopySpanM: z.number().min(0).max(16000),
  }),
})
