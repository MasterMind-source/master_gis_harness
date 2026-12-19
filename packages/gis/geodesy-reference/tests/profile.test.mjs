import assert from 'node:assert/strict'
import { test } from 'node:test'
import { profileFixture, pythonDomainCheck } from '../../rs-products/tests/profile-fixture.mjs'

void test('geodesy-reference pins builtin and custom profile bytes on both sides', async (t) => {
  await profileFixture(t, import.meta.url, { geoidOffsetM: 0.5, rows: 8, columns: 8 }, async ({ builtinSettings, customSettings }) => {
    const result = await pythonDomainCheck(import.meta.url, [builtinSettings, customSettings], `
import io, struct
def separation(profile):
    grid = struct.pack('<ddddiii', profile['south'], profile['westEastDegrees'],
                       profile['stepLat'], profile['stepLon'], profile['rows'], profile['columns'], 1)
    grid += struct.pack('<f', 7) * (profile['rows'] * profile['columns'])
    lat = profile['south'] + 3.5 * profile['stepLat']
    lon = profile['westEastDegrees'] + 3.5 * profile['stepLon']
    return backend['evaluate'](io.BytesIO(grid), lat, lon, profile) * profile['geoidScale'] + profile['geoidOffsetM']
print(json.dumps([separation(p) for p in settings]))
`)
    assert.deepEqual(result, [7, 7.5])
  })
})
