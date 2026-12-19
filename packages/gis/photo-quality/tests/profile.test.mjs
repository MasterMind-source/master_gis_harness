import assert from 'node:assert/strict'
import { test } from 'node:test'
import { profileFixture, pythonDomainCheck } from '../../rs-products/tests/profile-fixture.mjs'

void test('photo-quality pins builtin and custom profile bytes on both sides', async (t) => {
  await profileFixture(t, import.meta.url, { maxQuaternionNormError: 1e-7 }, async ({ builtinSettings, customSettings }) => {
    const result = await pythonDomainCheck(import.meta.url, [builtinSettings, customSettings], `
def audit(profile):
    try:
        return backend['camera_center']([1.0000005, 0, 0, 0], [1, 2, 3], profile)[0]
    except backend['Rejected'] as error:
        return str(error)
print(json.dumps([audit(p) for p in settings]))
`)
    assert.deepEqual(result, [[-1, -2, -3], 'ROTATION_INVALID'])
  })
})
