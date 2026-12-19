import assert from 'node:assert/strict'
import { test } from 'node:test'
import { profileBandMask } from '../src/profile-spec.ts'
import { profileFixture } from '../../rs-products/tests/profile-fixture.mjs'

void test('rs-hyperspectral pins builtin and custom profile bytes on both sides', async (t) => {
  const bandCentersNm = [450, 550, 665, 850]
  const bands = bandCentersNm.map((center_nm) => ({ center_nm, bad: false }))
  const changed = { minWavelengthNm: 400, maxWavelengthNm: 1020, bandCentersNm, excludedBands: [2], normalizedDifference: [4, 3] }
  await profileFixture(t, import.meta.url, changed, async ({ builtinSettings, customSettings }) => {
    assert.deepEqual(profileBandMask(bands, builtinSettings), [false, false, false, false])
    assert.deepEqual(profileBandMask(bands, customSettings), [false, true, false, false])
    assert.equal(profileBandMask(bands.slice(1), customSettings), undefined)
  })
})
