import { valueSchemaSpecToJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
/** Closed model input and canonical receipt declarations. @module */
const PROFILE = ['vector_geojson_to_gpkg', 'vector_gpkg_to_geojson', 'raster_envi_to_gtiff', 'raster_gtiff_to_envi', 'raster_envi_remote_to_gtiff', 'vector_shp_to_gpkg'] as const

/** Hard ceilings shared by deployment validation and worker receipt checks. */
export const ceilings = {
  maxFileBytes: 256 * 1024 * 1024, maxBatchBytes: 536870912, maxFeatures: 10000,
  maxCells: 64_000_000, maxOutputBytes: 536870912,
}

const fileList = { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
  path: { type: 'string', required: true }, sha256: { type: 'string', required: true }, sizeBytes: { type: 'integer', required: true },
  role: { type: 'string', enum: ['main', 'header', 'metadata', 'index', 'attributes', 'projection', 'encoding'], required: true },
} } } as const

/** Workspace requests for the strict converters and one-way import profiles. */
export const parameterSchema = {
  items: { type: 'array', required: true, description: '1–32 conversion or import items.', items: { type: 'object', additionalProperties: false, properties: {
    id: { type: 'string', required: true, description: 'Unique ASCII item identifier.' },
    profile: { type: 'string', enum: [...PROFILE], required: true, description: 'One fixed converter profile.' },
    input: { type: 'string', required: true, description: 'Existing path relative to the authenticated session workspace.' },
    outputStem: { type: 'string', required: true, description: 'Unique ASCII output filename stem.' },
    layer: { type: 'string', description: 'Exact layer name for vectors (the .shp stem for Shapefile). Omit for rasters.' },
  } } },
  outputDir: { type: 'string', required: true, description: 'New workspace-relative directory; never overwritten.' },
  lossPolicy: { type: 'string', enum: ['reject'], required: true, description: 'Reject any unsupported or lossy input.' },
  failurePolicy: { type: 'string', enum: ['atomic_batch'], required: true, description: 'Publish only after every item passes complete read-back QC.' },
} as const
const metadata = { oneOf: [
  { type: 'object', additionalProperties: false, properties: {
    kind: { type: 'string', const: 'vector', required: true }, driver: { type: 'string', enum: ['GeoJSON', 'GPKG', 'ESRI Shapefile'], required: true }, layer: { type: 'string', required: true }, crs: { type: 'string', required: true }, geometryType: { type: 'integer', required: true },
    fields: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { name: { type: 'string', required: true }, type: { type: 'string', required: true }, subtype: { type: 'integer', required: true } } } },
    featureCount: { type: 'integer', required: true }, featuresHash: { type: 'string', required: true },
  } },
  { type: 'object', additionalProperties: false, properties: {
    kind: { type: 'string', const: 'raster', required: true }, driver: { type: 'string', enum: ['GTiff', 'ENVI'], required: true }, crs: { type: 'string', required: true }, width: { type: 'integer', required: true }, height: { type: 'integer', required: true }, transform: { type: 'array', items: { type: 'number' }, required: true },
    bands: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
      type: { type: 'string', enum: ['Byte', 'UInt16', 'Int16', 'Float32'], required: true }, colorInterpretation: { type: 'string', enum: ['Undefined', 'Gray'], required: true }, nodata: { oneOf: [{ type: 'number' }, { type: 'null' }], required: true }, sampleHash: { type: 'string', required: true }, maskHash: { type: 'string', required: true },
    } } },
  } },
] } as const
/** Published file identities, metadata and readback results. */
export const outputSpec = { type: 'object', additionalProperties: false, properties: {
  success: { type: 'boolean', const: true, required: true }, tool: { type: 'string', const: 'gis_io_convert.batch', required: true }, schemaVersion: { type: 'string', const: '1', required: true },
  sessionId: { type: 'string', required: true }, callId: { type: 'string', required: true }, backend: { type: 'object', required: true, additionalProperties: false, properties: {
    identity: { type: 'string', required: true }, version: { type: 'string', required: true }, driversHash: { type: 'string', required: true },
  } }, outputDir: { type: 'string', required: true },
  items: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
    id: { type: 'string', required: true }, profile: { type: 'string', enum: [...PROFILE], required: true },
    inputFiles: fileList, outputFiles: fileList,
    sourceMetadata: { ...metadata, required: true }, outputMetadata: { ...metadata, required: true },
    changesAllowed: { type: 'array', required: true, items: { type: 'string', enum: ['container', 'driver', 'physical_layout', 'grayscale_interpretation_normalization', 'envi_metadata_companion', 'dbf_to_sqlite'] } }, losses: { type: 'array', required: true, items: { type: 'string' } },
    qc: { type: 'object', required: true, additionalProperties: false, properties: { status: { type: 'string', const: 'PASS', required: true }, checks: { type: 'array', items: { type: 'string' }, required: true } } },
  } } },
  qc: { type: 'object', required: true, additionalProperties: false, properties: { status: { type: 'string', const: 'PASS', required: true }, manifestHash: { type: 'string', required: true } } },
  scientificValidation: { type: 'string', const: 'UNVERIFIED', required: true }, cleanupWarnings: { type: 'array', required: true, items: { type: 'string' } },
} } as const


/** Enforced raw output JSON Schema for the native Tool runtime. */
export const outputSchema = valueSchemaSpecToJsonSchema(outputSpec)

/** Validated canonical receipt from the external Python process. */
export type Receipt = import('@deepseek-ai/dsh-tools').InferValue<typeof outputSpec>
/** Expected authenticated execution and exact model request. */
export interface ReceiptExpectation {
  request: unknown
  sessionId: string
  callId: string
  runtimeHash: string
  limits?: typeof ceilings
}

/** @param value - JSON data. @returns deterministic sorted-key encoding for runtime identity. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
  return JSON.stringify(value)
}

/** @param value - untrusted subprocess JSON. @param expected - authenticated call and request. @returns semantically validated receipt. */
export function parseReceipt(value: unknown, expected?: ReceiptExpectation): Receipt {
  const fail = (): never => { throw new Error('RECOVERY_REQUIRED: Invalid worker receipt; inspect outputDir/receipt.json') }
  if (validateJsonSchemaValue(outputSchema, value, '').length) fail()
  // JSON validation is the external process trust check; no typed caller values are revalidated.
  const receipt = value as Receipt
  const hash = (text: string) => /^[a-f0-9]{64}$/.test(text)
  const integer = (n: number, min: number, max: number) => Number.isSafeInteger(n) && n >= min && n <= max
  const path = (text: string) => text.length > 0 && text.length <= 1024 && !/[\\\0:]/.test(text) && text.split('/').every(p => p !== '' && p !== '.' && p !== '..' && !p.startsWith('.gis-convert-'))
  const equal = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b)
  if (!receipt.sessionId || !receipt.callId || !path(receipt.outputDir) || !hash(receipt.backend.driversHash) || !/^GDAL\/OGR:[a-f0-9]{64}$/.test(receipt.backend.identity) || receipt.backend.version !== '3.11.5' || !hash(receipt.qc.manifestHash) || !integer(receipt.items.length, 1, 32)) fail()
  const limits = expected?.limits ?? ceilings
  const ids = new Set<string>(), paths = new Set<string>()
  for (const item of receipt.items) {
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(item.id) || ids.has(item.id.toLowerCase()) || item.losses.length) fail()
    ids.add(item.id.toLowerCase())
    const drivers = ({
      vector_shp_to_gpkg: ['ESRI Shapefile', 'GPKG'],
      vector_geojson_to_gpkg: ['GeoJSON', 'GPKG'],
      vector_gpkg_to_geojson: ['GPKG', 'GeoJSON'],
      raster_envi_remote_to_gtiff: ['ENVI', 'GTiff'],
      raster_envi_to_gtiff: ['ENVI', 'GTiff'],
      raster_gtiff_to_envi: ['GTiff', 'ENVI'],
    } as const)[item.profile]
    const remote = item.profile === 'raster_envi_remote_to_gtiff'
    const shp = item.profile === 'vector_shp_to_gpkg'
    const extensions = { 'ESRI Shapefile': '.shp', GeoJSON: '.geojson', GPKG: '.gpkg', ENVI: '.dat', GTiff: '.tif' } as const
    for (const [index, files] of [item.inputFiles, item.outputFiles].entries()) {
      const driver = drivers[index === 0 ? 0 : 1]
      const main = files[0]
      if (!main) return fail()
      const suffix = extensions[driver]
      if (main.role !== 'main' || !main.path.endsWith(suffix)) fail()
      const stem = main.path.slice(0, -suffix.length)
      const companions = new Map<string, string>()
      if (driver === 'ENVI') companions.set('header', '.hdr')
      if (driver === 'GTiff' && remote) companions.set('metadata', '.envi.json')
      if (driver === 'ESRI Shapefile') {
        companions.set('index', '.shx').set('attributes', '.dbf').set('projection', '.prj')
        if (files.length === 5) companions.set('encoding', '.cpg')
      }
      if (files.length !== companions.size + 1) fail()
      if (remote && driver === 'ENVI' && (files[1]?.sizeBytes ?? 0) > 1048576) fail()
      if (driver === 'ESRI Shapefile' && (files[4]?.sizeBytes ?? 0) > 64) fail()
      for (const [i, [role, ext]] of [...companions].entries()) {
        const file = files[i + 1]
        if (file?.role !== role || file.path !== stem + ext) fail()
      }
      const cap = index === 0 ? limits.maxFileBytes : limits.maxOutputBytes
      for (const file of files) {
        if (!path(file.path) || !hash(file.sha256) || !integer(file.sizeBytes, 1, cap)) fail()
        if (index === 1) {
          if (!file.path.startsWith(receipt.outputDir + '/') || file.path.slice(receipt.outputDir.length + 1).includes('/') || paths.has(file.path)) fail()
          paths.add(file.path)
        }
      }
    }
    const a = item.sourceMetadata, b = item.outputMetadata
    if (a.driver !== drivers[0] || b.driver !== drivers[1] || !a.crs || !b.crs) fail()
    let normalized = false
    if (item.profile.startsWith('vector_')) {
      if (a.kind !== 'vector' || b.kind !== 'vector') fail()
      if (a.kind === 'vector' && b.kind === 'vector') {
        if (!/^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(a.layer) || a.layer !== b.layer
          || !integer(a.featureCount, 1, limits.maxFeatures) || a.featureCount !== b.featureCount
          || !hash(a.featuresHash) || a.featuresHash !== b.featuresHash
          || !equal(a.fields, b.fields) || !integer(a.geometryType, 0, 7) || a.geometryType !== b.geometryType) fail()
        if (a.fields.some(f => !f.name || !['Integer', 'Integer64', 'Real', 'String'].includes(f.type) || !integer(f.subtype, 0, 1))) fail()
      }
    } else {
      if (a.kind !== 'raster' || b.kind !== 'raster') fail()
      if (a.kind === 'raster' && b.kind === 'raster') {
        for (const state of [a, b]) {
          const dx = state.transform[1], dy = state.transform[5]
          if (!integer(state.width, 1, limits.maxCells) || !integer(state.height, 1, limits.maxCells)
            || !integer(state.bands.length, 1, 32) || state.width * state.height * state.bands.length > limits.maxCells
            || state.transform.length !== 6 || !state.transform.every(Number.isFinite)
            || dx === undefined || dy === undefined || dx <= 0 || dy >= 0 || state.transform[2] !== 0 || state.transform[4] !== 0) fail()
          if (state.bands.some(band => !hash(band.sampleHash) || !hash(band.maskHash)
            || (band.nodata !== null && !Number.isFinite(band.nodata)))) fail()
        }
        if (a.width !== b.width || a.height !== b.height || !equal(a.transform, b.transform) || a.bands.length !== b.bands.length) fail()
        for (const [i, band] of a.bands.entries()) {
          const out = b.bands[i]
          if (!out) return fail()
          const { colorInterpretation: ac, ...av } = band, { colorInterpretation: bc, ...bv } = out
          if (!equal(av, bv)) fail()
          if (ac !== bc) normalized = true
        }
      }
    }
    const allowed = ['container', 'driver', 'physical_layout', ...(normalized ? ['grayscale_interpretation_normalization'] : [])]
    const checks = ['full_readback', 'file_identity', 'crs', 'common_subset_metadata', ...(a.kind === 'raster' ? ['color_interpretation'] : [])]
    if (remote) {
      allowed.push('envi_metadata_companion')
      checks.push('raw_dn', 'default_scale_offset', 'envi_manifest')
    }
    if (shp) {
      allowed.push('dbf_to_sqlite')
      checks.push('shp_group', 'field_mapping', 'encoding', 'geometry_wkb')
      if (a.kind !== 'vector' || ![1, 2, 3, 4, 5, 6].includes(a.geometryType)
        || item.inputFiles[0]?.path.split('/').pop() !== a.layer + '.shp') fail()
    }
    if (!equal(item.changesAllowed, allowed) || !equal(item.qc.checks, checks)) fail()
  }
  const totalBytes = receipt.items.flatMap(item => item.inputFiles.concat(item.outputFiles))
    .reduce((sum, file) => sum + file.sizeBytes, 0)
  if (totalBytes > Math.min(limits.maxBatchBytes, limits.maxOutputBytes)) fail()
  if (expected) {
    const requestSchema = valueSchemaSpecToJsonSchema({ type: 'object', additionalProperties: false, properties: parameterSchema })
    if (validateJsonSchemaValue(requestSchema, expected.request, '').length) fail()
    const request = expected.request as import('@deepseek-ai/dsh-tools').InferValue<{ type: 'object'; additionalProperties: false; properties: typeof parameterSchema }>
    if (receipt.sessionId !== expected.sessionId || receipt.callId !== expected.callId || receipt.outputDir !== request.outputDir || receipt.backend.identity !== `GDAL/OGR:${expected.runtimeHash}` || receipt.items.length !== request.items.length) fail()
    request.items.forEach((item, i) => {
      const actual = receipt.items[i]
      if (!actual) return fail()
      if (actual.id !== item.id || actual.profile !== item.profile || actual.inputFiles[0]?.path !== item.input || actual.outputFiles[0]?.path !== `${request.outputDir}/${item.outputStem}${actual.outputFiles[0]?.path.slice(actual.outputFiles[0].path.lastIndexOf('.'))}`) fail()
      if (actual.sourceMetadata.kind === 'vector' && actual.sourceMetadata.layer !== item.layer) fail()
    })
  }
  return receipt
}
