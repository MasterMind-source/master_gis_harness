import assert from 'node:assert/strict'
import { test } from 'node:test'
import { interpret } from '../src/metadata.ts'
import { profileFixture } from './profile-fixture.mjs'

function metadata(platform, settings) {
  const product = (platform === 'LANDSAT_8' ? 'LC08' : 'LC09') + '_L2SR_001002_20250101_20250102_02_T1'
  const contents = {
    LANDSAT_PRODUCT_ID: product, COLLECTION_NUMBER: '02', COLLECTION_CATEGORY: 'T1', OUTPUT_FORMAT: 'GEOTIFF',
    PROCESSING_LEVEL: 'L2SR', FILE_NAME_QUALITY_L1_PIXEL: product + '_QA_PIXEL.TIF', DATA_TYPE_QUALITY_L1_PIXEL: 'UINT16',
    FILE_NAME_QUALITY_L1_RADIOMETRIC_SATURATION: product + '_QA_RADSAT.TIF', DATA_TYPE_QUALITY_L1_RADIOMETRIC_SATURATION: 'UINT16',
    FILE_NAME_QUALITY_L2_AEROSOL: product + '_SR_QA_AEROSOL.TIF', DATA_TYPE_QUALITY_L2_AEROSOL: 'UINT8',
  }
  const scales = {}
  for (const { band } of settings.reflectance) {
    contents['FILE_NAME_BAND_' + band] = product + '_SR_B' + band + '.TIF'
    contents['DATA_TYPE_BAND_' + band] = 'UINT16'
    scales['REFLECTANCE_MULT_BAND_' + band] = settings.reflectanceScale
    scales['REFLECTANCE_ADD_BAND_' + band] = settings.reflectanceOffset
    scales['QUANTIZE_CAL_MIN_BAND_' + band] = 1
    scales['QUANTIZE_CAL_MAX_BAND_' + band] = 65535
  }
  const projection = {
    UTM_ZONE: 16, MAP_PROJECTION: 'UTM', DATUM: 'WGS84', ELLIPSOID: 'WGS84', ORIENTATION: 'NORTH_UP',
    GRID_CELL_SIZE_REFLECTIVE: 30, REFLECTIVE_SAMPLES: 2, REFLECTIVE_LINES: 2,
  }
  for (const [corner, x, y] of [['UL', 0, 30], ['UR', 30, 30], ['LL', 0, 0], ['LR', 30, 0]]) {
    projection['CORNER_' + corner + '_LAT_PRODUCT'] = 30
    projection['CORNER_' + corner + '_LON_PRODUCT'] = -87
    projection['CORNER_' + corner + '_PROJECTION_X_PRODUCT'] = 500000 + x
    projection['CORNER_' + corner + '_PROJECTION_Y_PRODUCT'] = 3320000 + y
  }
  return Buffer.from(JSON.stringify({
    LANDSAT_METADATA_FILE: {
      PRODUCT_CONTENTS: contents,
      IMAGE_ATTRIBUTES: {
        SPACECRAFT_ID: platform, SENSOR_ID: 'OLI_TIRS', DATE_ACQUIRED: '2025-01-01', SCENE_CENTER_TIME: '12:00:00Z',
        WRS_PATH: 1, WRS_ROW: 2, WRS_TYPE: '2',
      },
      LEVEL2_PROCESSING_RECORD: {
        LANDSAT_PRODUCT_ID: product, PROCESSING_LEVEL: 'L2SR', DATE_PRODUCT_GENERATED: '2025-01-02T12:00:00Z',
        PROCESSING_SOFTWARE_VERSION: '1.0', ALGORITHM_SOURCE_SURFACE_REFLECTANCE: 'LaSRC',
      },
      LEVEL2_SURFACE_REFLECTANCE_PARAMETERS: scales,
      PROJECTION_ATTRIBUTES: projection,
    },
  }))
}

void test('rs-products pins builtin and custom profile bytes on both sides', async (t) => {
  const changed = { platform: 'LANDSAT_9', reflectance: [{ band: 4, role: 'red', minWavelengthUm: 0.64, maxWavelengthUm: 0.67 }] }
  await profileFixture(t, import.meta.url, changed, async ({ builtinSettings, customSettings }) => {
    const baseline = interpret(metadata('LANDSAT_8', builtinSettings)).metadata
    assert.equal(baseline.reflectance.length, 7)
    assert.deepEqual(baseline.reflectance[3].nominal_wavelength_um, [0.64, 0.67])
    const landsat9 = metadata('LANDSAT_9', customSettings)
    assert.throws(() => interpret(landsat9), { code: 'UNSUPPORTED_PRODUCT' })
    const selected = interpret(landsat9, customSettings).metadata
    assert.equal(selected.platform, 'LANDSAT_9')
    assert.deepEqual(selected.reflectance.map(({ band, role }) => [band, role]), [[4, 'red']])
  })
})
