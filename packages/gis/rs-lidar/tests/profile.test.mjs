import assert from 'node:assert/strict'
import { test } from 'node:test'
import { profileFixture, pythonDomainCheck } from '../../rs-products/tests/profile-fixture.mjs'

void test('rs-lidar pins builtin and custom profile bytes on both sides', async (t) => {
  await profileFixture(t, import.meta.url, { goodStaleReturnFlag: 1, minSamples: 8, minCanopySpanM: 2 }, async ({ builtinSettings, customSettings }) => {
    const result = await pythonDomainCheck(import.meta.url, [builtinSettings, customSettings], `
def audit(profile):
    try:
        backend['check_return_quality'](1, 0, profile)
    except backend['Refusal'] as error:
        return str(error)
    return 'ACCEPTED'
print(json.dumps([audit(p) for p in settings]))
`)
    assert.deepEqual(result, ['QUALITY_EXCLUDED', 'ACCEPTED'])
  })
})
