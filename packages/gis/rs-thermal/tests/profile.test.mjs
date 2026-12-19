import assert from 'node:assert/strict'
import { test } from 'node:test'
import { profileFixture, pythonDomainCheck } from '../../rs-products/tests/profile-fixture.mjs'

void test('rs-thermal pins builtin and custom profile bytes on both sides', async (t) => {
  await profileFixture(t, import.meta.url, { quantity: 'emissivity-corrected', emissivity: 0.98, k1: 800, k2: 1300 }, async ({ builtinSettings, customSettings }) => {
    const result = await pythonDomainCheck(import.meta.url, [builtinSettings, customSettings], `
import math
def corrected(profile):
    brightness = backend['planck_temperature'](math.log1p, 10, profile)
    return [brightness, brightness / backend['emissivity_denominator'](brightness, profile)]
print(json.dumps([corrected(p) for p in settings]))
`)
    const [[builtinBrightness, builtinCorrected], [customBrightness, customCorrected]] = result
    assert.equal(builtinBrightness, builtinCorrected)
    assert(Math.abs(builtinBrightness - 1321.0789 / Math.log1p(774.8853 / 10)) < 1e-10)
    assert(Math.abs(customBrightness - 1300 / Math.log1p(800 / 10)) < 1e-10)
    assert(customCorrected > customBrightness)
  })
})
