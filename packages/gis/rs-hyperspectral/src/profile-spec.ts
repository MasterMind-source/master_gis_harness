/** DatasetProfile fields consumed by the rs-hyperspectral adapter. */
import { z } from 'zod'

/** Strict profile document accepted by the host and isolated worker. */
export const profileSpec = z.strictObject({
  variant: z.literal('gis-rs-hyperspectral'),
  python: z.literal('3'),
  limits: z.strictObject({ profileVersion: z.literal(1) }),
  settings: z.strictObject({
    minWavelengthNm: z.number().min(100).max(3000), maxWavelengthNm: z.number().min(250).max(25000),
    minSharedBands: z.number().int().min(3).max(512),
    bandCentersNm: z.array(z.number().min(100).max(25000)).max(512),
    excludedBands: z.array(z.number().int().min(1).max(512)).max(512),
    normalizedDifference: z.array(z.number().int().min(1).max(512)).max(2),
  }),
})

interface SpectralBand {
  center_nm: number
  bad: boolean
}

/** Check the profile wavelength grid and combine its exclusions with the source band flags.
 * @param bands - The ordered wavelengths and bad-band flags from the reflectance input.
 * @param settings - Selected sensor profile settings.
 * @returns Per-band rejection flags, or undefined when the source and profile grids disagree.
 */
export function profileBandMask(bands: readonly SpectralBand[],
  settings: z.infer<typeof profileSpec>['settings']): boolean[] | undefined {
  const { bandCentersNm, excludedBands, minWavelengthNm, maxWavelengthNm } = settings
  if (minWavelengthNm > maxWavelengthNm || (bandCentersNm.length > 0 && bandCentersNm.length !== bands.length)
    || bands.some((band, index) => band.center_nm < minWavelengthNm || band.center_nm > maxWavelengthNm
      || (bandCentersNm.length > 0 && band.center_nm !== bandCentersNm[index]))
    || excludedBands.some(band => band > bands.length)) return undefined
  const excluded = new Set(excludedBands)
  return bands.map((band, index) => band.bad || excluded.has(index + 1))
}
