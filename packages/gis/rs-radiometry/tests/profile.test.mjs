import assert from 'node:assert/strict'
import { test } from 'node:test'
import { profileFixture, pythonDomainCheck } from '../../rs-products/tests/profile-fixture.mjs'

void test('rs-radiometry pins builtin and custom profile bytes on both sides', async (t) => {
  await profileFixture(t, import.meta.url, { bands: [3, 4, 5], gain: 0.00003, irradiance: 5 }, async ({ builtinSettings, customSettings }) => {
    const result = await pythonDomainCheck(import.meta.url, [builtinSettings, customSettings], `print(json.dumps([backend['solar_factor'](p, 90) for p in settings]))`)
    assert.deepEqual(result, [Math.PI, Math.PI / 5])
  })
})
