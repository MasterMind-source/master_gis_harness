import assert from 'node:assert/strict'
import { test } from 'node:test'
import { profileFixture, pythonDomainCheck } from '../../rs-products/tests/profile-fixture.mjs'

void test('stat-regression pins builtin and custom profile bytes on both sides', async (t) => {
  await profileFixture(t, import.meta.url, { rasterResponseName: 'moisture', ratioName: 'B5_over_B2', numeratorBand: 5, denominatorBand: 2 }, async ({ builtinSettings, customSettings }) => {
    const result = await pythonDomainCheck(import.meta.url, [builtinSettings, customSettings], `print(json.dumps([backend['ratio_feature'](p)['source_field'] for p in settings]))`)
    assert.deepEqual(result, ['B4/B3', 'B5/B2'])
  })
})
