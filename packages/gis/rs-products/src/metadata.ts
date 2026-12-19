/** Interpret the supported USGS Landsat 8 Collection 2 Level-2 MTL profile. */
import { z } from 'zod'
import { builtinSettings } from './profiles.ts'

export const profile = 'usgs-landsat8-c2-level2-mtl-json@1'
const group = z.record(z.string().regex(/^[A-Z][A-Z0-9_]{0,94}$/u), z.union([z.string().max(2048), z.number()]))
const envelope = z.strictObject({ LANDSAT_METADATA_FILE: z.record(z.string().regex(/^[A-Z][A-Z0-9_]{0,94}$/u), group) })
type Group = z.infer<typeof group>
const scalePattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_. -]{0,79}$/u
const productPattern = /^LC0([89])_(L2SP|L2SR)_(\d{3})(\d{3})_(\d{8})_(\d{8})_02_(T1|T2)$/u
const corners = ['UL', 'UR', 'LL', 'LR'] as const

const errors = {
  INVALID_METADATA: 'Use a valid Landsat flat-group MTL JSON and restore required product fields.',
  UNSUPPORTED_PRODUCT: 'Use Collection 2 Level-2 L2SP or L2SR Tier 1 or Tier 2 metadata matching the selected Landsat profile.',
  INVALID_GRID: 'Restore matching north-up 30 metre grid dimensions and projected pixel centres.',
  UNSUPPORTED_PROJECTION: 'Use declared WGS 84 UTM with an unambiguous hemisphere or Antarctic Polar Stereographic.',
  INVALID_CALIBRATION: 'Restore the Collection 2 Level-2 band identity, datatype, range and scale fields.',
} as const

/** Report a field path from a known mapping when a source violates the profile. */
export class MetadataError extends Error {
  constructor(readonly code: keyof typeof errors, field?: string) {
    super(code + ': ' + errors[code] + (field ? ' Field: ' + field + '.' : ''))
  }
}

const fail = (code: keyof typeof errors, field?: string): never => { throw new MetadataError(code, field) }
const coordinate = (value: number, limit: number) => Math.abs(value) <= limit
const close = (a: number, b: number) => Math.abs(a - b) <= 0.002
const key = (prefix: string, band: string | number) => prefix + String(band)

function parse(input: Uint8Array) {
  let text: string
  let raw: unknown
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(input)
    raw = JSON.parse(text)
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) return fail('INVALID_METADATA')
    throw error
  }
  // JSON.parse accepts duplicate keys. Check decoded property names before mapping a valid JSON document.
  const keys: Set<string>[] = []
  let last = ''
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}:]/gu)) {
    if (token === '{') keys.push(new Set())
    else if (token === '}') keys.pop()
    else if (token === ':') {
      const seen = keys.at(-1)
      const name: unknown = JSON.parse(last)
      if (typeof name !== 'string' || !seen || seen.has(name)) return fail('INVALID_METADATA')
      seen.add(name)
    }
    last = token
  }
  const parsed = envelope.safeParse(raw)
  if (!parsed.success) return fail('INVALID_METADATA')
  const groups = parsed.data.LANDSAT_METADATA_FILE
  if (Object.keys(groups).length > 32 || Object.values(groups).some(items => Object.keys(items).length > 180)) {
    return fail('INVALID_METADATA')
  }
  return groups
}

class Fields {
  readonly used = new Map<string, Set<string>>()

  constructor(private readonly groups: Record<string, Group>) {}

  take(groupName: string, field: string, optional = false) {
    const known = this.used.get(groupName) ?? new Set<string>()
    known.add(field)
    this.used.set(groupName, known)
    const value = this.groups[groupName]?.[field]
    if (value === undefined && !optional) return fail('INVALID_METADATA', groupName + '.' + field)
    return value
  }

  text(groupName: string, field: string) {
    const value = this.take(groupName, field)
    if (typeof value !== 'string' || value.length === 0) return fail('INVALID_METADATA', groupName + '.' + field)
    return value
  }

  number(groupName: string, field: string, optional = false) {
    const value = this.take(groupName, field, optional)
    if (value === undefined) return undefined
    if (typeof value === 'string' && !scalePattern.test(value)) return fail('INVALID_METADATA', groupName + '.' + field)
    const number = Number(value)
    if (!Number.isFinite(number)) return fail('INVALID_METADATA', groupName + '.' + field)
    return number
  }

  numeric(groupName: string, field: string) {
    return this.number(groupName, field) ?? fail('INVALID_METADATA', groupName + '.' + field)
  }

  unmapped() {
    const groups = []
    for (const [name, fields] of Object.entries(this.groups).sort(([a], [b]) => a.localeCompare(b, 'en'))) {
      const remaining = Object.keys(fields).filter(field => !this.used.get(name)?.has(field)).sort()
      if (remaining.length) groups.push({ group: name, fields: remaining })
    }
    return groups
  }
}

function grid(fields: Fields) {
  const attr = 'PROJECTION_ATTRIBUTES'
  const text = (key: string) => fields.text(attr, key)
  const number = (key: string) => fields.numeric(attr, key)
  const width = number('REFLECTIVE_SAMPLES')
  const height = number('REFLECTIVE_LINES')
  const metres = number('GRID_CELL_SIZE_REFLECTIVE')
  if (metres !== 30 || text('ORIENTATION') !== 'NORTH_UP' ||
      ![width, height].every(value => Number.isSafeInteger(value) && value >= 2 && value <= 30000)) {
    return fail('INVALID_GRID')
  }
  const projected = corners.map(corner => ({
    corner,
    x: number('CORNER_' + corner + '_PROJECTION_X_PRODUCT'),
    y: number('CORNER_' + corner + '_PROJECTION_Y_PRODUCT'),
    latitude: number('CORNER_' + corner + '_LAT_PRODUCT'),
    longitude: number('CORNER_' + corner + '_LON_PRODUCT'),
  }))
  const [ul, ur, ll, lr] = projected
  if (!(ul && ur && ll && lr) || projected.some(p => !coordinate(p.x, 20_000_000) || !coordinate(p.y, 20_000_000)
      || !coordinate(p.latitude, 90) || !coordinate(p.longitude, 180))) return fail('INVALID_GRID')
  if (!close(ur.x - ul.x, (width - 1) * metres) || !close(ul.y - ll.y, (height - 1) * metres) ||
      !close(ul.x, ll.x) || !close(ur.x, lr.x) || !close(ul.y, ur.y) || !close(ll.y, lr.y)) return fail('INVALID_GRID')
  const projection = text('MAP_PROJECTION')
  if (text('DATUM') !== 'WGS84' || text('ELLIPSOID') !== 'WGS84') return fail('UNSUPPORTED_PROJECTION')
  const reference = projection === 'UTM'
    ? utm(number('UTM_ZONE'), projected.map(point => point.latitude))
    : polar(projection, number, projected.map(point => point.latitude))
  return {
    ...reference, width, height, pixel_size_m: metres, axes: 'EASTING_NORTHING',
    pixel_reference: 'CENTER', corner_pixel_centers: projected,
  } as const
}

function utm(zone: number, latitudes: number[]) {
  if (!Number.isSafeInteger(zone) || zone < 1 || zone > 60) return fail('UNSUPPORTED_PROJECTION')
  if (latitudes.every(value => value > 0 && value <= 84)) return { projection: 'UTM', epsg: 32600 + zone, zone, hemisphere: 'N' }
  if (latitudes.every(value => value < 0 && value >= -80)) return { projection: 'UTM', epsg: 32700 + zone, zone, hemisphere: 'S' }
  return fail('UNSUPPORTED_PROJECTION')
}

function polar(projection: string, number: (field: string) => number, latitudes: number[]) {
  if (projection !== 'PS' || !latitudes.every(value => value <= -60) || number('VERTICAL_LON_FROM_POLE') !== 0
      || number('TRUE_SCALE_LAT') !== -71 || number('FALSE_EASTING') !== 0 || number('FALSE_NORTHING') !== 0) {
    return fail('UNSUPPORTED_PROJECTION')
  }
  return { projection: 'ANTARCTIC_POLAR_STEREOGRAPHIC', epsg: 3031 }
}

function declaredBand(fields: Fields, productId: string, fileField: string, typeField: string, suffix: string, datatype: string) {
  const file = fields.text('PRODUCT_CONTENTS', fileField)
  if (file !== productId + suffix + '.TIF' || fields.text('PRODUCT_CONTENTS', typeField) !== datatype) {
    return fail('INVALID_CALIBRATION', fileField)
  }
  return { file, datatype }
}

function scaling(fields: Fields, groupName: string, names: [string, string, string, string],
  expectedScale: number, expectedOffset: number) {
  const [factorKey, offsetKey, minKey, maxKey] = names
  const scale = fields.numeric(groupName, factorKey)
  const offset = fields.numeric(groupName, offsetKey)
  const encoded_min = fields.numeric(groupName, minKey)
  const encoded_max = fields.numeric(groupName, maxKey)
  if (scale !== expectedScale || offset !== expectedOffset || encoded_min !== 1 || encoded_max !== 65535) {
    return fail('INVALID_CALIBRATION', groupName)
  }
  return { scale, offset, encoded_min, encoded_max, fill_dn: 0, operation: 'DN_TIMES_SCALE_PLUS_OFFSET' }
}

function cloud(value: number | undefined) {
  if (value === undefined || value === -1) return null
  if (value < 0 || value > 100) return fail('INVALID_METADATA', 'IMAGE_ATTRIBUTES cloud cover')
  return value
}

/** Map the pinned USGS MTL fields, preserving source precision and reporting unmapped names. */
export function interpret(input: Uint8Array, spec = builtinSettings) {
  if (new Set(spec.reflectance.map(band => band.role)).size !== spec.reflectance.length
    || new Set(spec.reflectance.map(band => band.band)).size !== spec.reflectance.length
    || spec.reflectance.some(band => band.minWavelengthUm >= band.maxWavelengthUm)) return fail('INVALID_CALIBRATION')
  const groups = parse(input)
  const fields = new Fields(groups)
  const product = (field: string) => fields.text('PRODUCT_CONTENTS', field)
  const image = (field: string) => fields.text('IMAGE_ATTRIBUTES', field)
  const processing = (field: string) => fields.text('LEVEL2_PROCESSING_RECORD', field)
  const product_id = product('LANDSAT_PRODUCT_ID')
  const id = productPattern.exec(product_id)
  if (!id || spec.platform !== (id[1] === '8' ? 'LANDSAT_8' : 'LANDSAT_9') || image('SPACECRAFT_ID') !== spec.platform || image('SENSOR_ID') !== 'OLI_TIRS' ||
      product('COLLECTION_NUMBER') !== '02' || product('OUTPUT_FORMAT') !== 'GEOTIFF') return fail('UNSUPPORTED_PRODUCT')
  const level = product('PROCESSING_LEVEL')
  const category = product('COLLECTION_CATEGORY')
  const date = image('DATE_ACQUIRED')
  const time = image('SCENE_CENTER_TIME')
  const generated = processing('DATE_PRODUCT_GENERATED')
  const acquired = date + 'T' + time
  const wrs_path = fields.numeric('IMAGE_ATTRIBUTES', 'WRS_PATH')
  const wrs_row = fields.numeric('IMAGE_ATTRIBUTES', 'WRS_ROW')
  const software = processing('PROCESSING_SOFTWARE_VERSION')
  const reflectance_algorithm = processing('ALGORITHM_SOURCE_SURFACE_REFLECTANCE')
  if (image('WRS_TYPE') !== '2' || wrs_path !== Number(id[3]) || wrs_row !== Number(id[4]) ||
      wrs_path < 1 || wrs_path > 233 || wrs_row < 1 || wrs_row > 248 ||
      level !== id[2] || category !== id[7] || product_id !== processing('LANDSAT_PRODUCT_ID') ||
      level !== processing('PROCESSING_LEVEL') || !z.iso.date().safeParse(date).success ||
      !/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?Z$/u.test(time) ||
      !z.iso.datetime().safeParse(generated).success || date.replaceAll('-', '') !== id[5] ||
      generated.slice(0,10).replaceAll('-', '') !== id[6] || Date.parse(generated) < Date.parse(acquired) ||
      !identifier.test(software) || !identifier.test(reflectance_algorithm)) return fail('INVALID_METADATA')
  const projection = grid(fields)
  const reflectance = spec.reflectance.map(({ band, role, minWavelengthUm, maxWavelengthUm }) => {
    const nominal_wavelength_um = [minWavelengthUm, maxWavelengthUm]
    return { band, role, nominal_wavelength_um, unit: '1',
      ...declaredBand(fields, product_id, key('FILE_NAME_BAND_', band), key('DATA_TYPE_BAND_', band), key('_SR_B', band), 'UINT16'),
      ...scaling(fields, 'LEVEL2_SURFACE_REFLECTANCE_PARAMETERS', [
        key('REFLECTANCE_MULT_BAND_', band), key('REFLECTANCE_ADD_BAND_', band),
        key('QUANTIZE_CAL_MIN_BAND_', band), key('QUANTIZE_CAL_MAX_BAND_', band),
      ], spec.reflectanceScale, spec.reflectanceOffset),
    }
  })
  const thermalBand = 'ST_B' + String(spec.temperatureBand)
  let temperature = null
  if (level === 'L2SP') {
    const algorithm = processing('ALGORITHM_SOURCE_SURFACE_TEMPERATURE')
    if (!identifier.test(algorithm)) return fail('INVALID_METADATA', 'ALGORITHM_SOURCE_SURFACE_TEMPERATURE')
    if (fields.numeric('PROJECTION_ATTRIBUTES','THERMAL_LINES') !== projection.height ||
        fields.numeric('PROJECTION_ATTRIBUTES','THERMAL_SAMPLES') !== projection.width ||
        fields.numeric('PROJECTION_ATTRIBUTES','GRID_CELL_SIZE_THERMAL') !== projection.pixel_size_m) return fail('INVALID_GRID')
    temperature = { band: spec.temperatureBand, role: 'surface_temperature', unit: 'K', algorithm,
      ...declaredBand(fields, product_id, 'FILE_NAME_BAND_' + thermalBand, 'DATA_TYPE_BAND_' + thermalBand, '_' + thermalBand, 'UINT16'),
      ...scaling(fields, 'LEVEL2_SURFACE_TEMPERATURE_PARAMETERS', [
        'TEMPERATURE_MULT_BAND_' + thermalBand, 'TEMPERATURE_ADD_BAND_' + thermalBand,
        'QUANTIZE_CAL_MINIMUM_BAND_' + thermalBand, 'QUANTIZE_CAL_MAXIMUM_BAND_' + thermalBand,
      ], spec.temperatureScale, spec.temperatureOffset),
    }
  } else if (groups.LEVEL2_SURFACE_TEMPERATURE_PARAMETERS || fields.take('PRODUCT_CONTENTS','FILE_NAME_BAND_' + thermalBand,true) !== undefined ||
      fields.take('LEVEL2_PROCESSING_RECORD','ALGORITHM_SOURCE_SURFACE_TEMPERATURE',true) !== undefined) {
    return fail('INVALID_CALIBRATION', 'L2SR temperature declaration')
  }
  const qa = [
    { role: 'pixel_quality', ...declaredBand(fields, product_id, 'FILE_NAME_QUALITY_L1_PIXEL',
      'DATA_TYPE_QUALITY_L1_PIXEL','_QA_PIXEL','UINT16') },
    { role: 'radiometric_saturation', ...declaredBand(fields, product_id, 'FILE_NAME_QUALITY_L1_RADIOMETRIC_SATURATION',
      'DATA_TYPE_QUALITY_L1_RADIOMETRIC_SATURATION','_QA_RADSAT','UINT16') },
    { role: 'aerosol_quality', ...declaredBand(fields, product_id, 'FILE_NAME_QUALITY_L2_AEROSOL',
      'DATA_TYPE_QUALITY_L2_AEROSOL','_SR_QA_AEROSOL','UINT8') },
  ]
  const cloud_cover_percent = cloud(fields.number('IMAGE_ATTRIBUTES','CLOUD_COVER',true))
  const cloud_cover_land_percent = cloud(fields.number('IMAGE_ATTRIBUTES','CLOUD_COVER_LAND',true))
  return {
    metadata: {
      product_id, platform: spec.platform, sensor: 'OLI_TIRS', collection: '02', level, category,
      acquired_utc: acquired, generated_utc: generated, processing_software: software, reflectance_algorithm,
      wrs: { version: 2, path: wrs_path, row: wrs_row }, grid: projection, reflectance, temperature,
      quality: { cloud_cover_percent, cloud_cover_land_percent, declared_files: qa, reference: 'USGS Landsat 8-9 Collection 2 QA' },
    },
    unmapped: fields.unmapped(),
  }
}
