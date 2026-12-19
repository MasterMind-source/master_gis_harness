import assert from 'node:assert/strict'
import { test } from 'node:test'
import { profileFixture, pythonDomainCheck } from '../../rs-products/tests/profile-fixture.mjs'

void test('rs-sar pins builtin and custom profile bytes on both sides', async (t) => {
  await profileFixture(t, import.meta.url, { polarization: 'VH', minIncidenceDegrees: 25, maxIncidenceDegrees: 40, speckleRadius: 1 }, async ({ builtinSettings, customSettings }) => {
    const result = await pythonDomainCheck(import.meta.url, [builtinSettings, customSettings], `
class Raster:
    def GetMetadataItem(self, key):
        return {
            'PRODUCT_TYPE': 'RTC-S1', 'PRODUCT_LEVEL': 'L2', 'PRODUCT_VERSION': '1.0',
            'PLATFORM': 'Sentinel-1A', 'BURST_ID': 't001_000001_iw1',
            'ZERO_DOPPLER_START_TIME': '2025-01-01T00:00:00Z',
            'PROCESSING_INFORMATION_OUTPUT_BACKSCATTER_NORMALIZATION_CONVENTION': 'gamma0',
            'PROCESSING_INFORMATION_OUTPUT_BACKSCATTER_EXPRESSION_CONVENTION': 'linear backscatter intensity',
            'INCIDENCE_ANGLE': '45',
        }[key]
def audit(profile):
    try:
        backend['check_source_metadata'](Raster(), {'burst':'t001_000001_iw1','acquired':'2025-01-01T00:00:00Z'}, profile)
    except backend['Refusal'] as error:
        return str(error)
    return 'ACCEPTED'
print(json.dumps([audit(p) for p in settings]))
`)
    assert.deepEqual(result, ['ACCEPTED', 'PRODUCT_MISMATCH'])
  })
})
