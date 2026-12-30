/** Exercise the source plugin with real GIS sandbox execution and an external artifact readback. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import '../../sandbox-runner/tests/isolated-broker.mjs'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { apply, name } from '../src/index.ts'
import { governance, toolName } from '../src/v8.ts'

const python = (code, ...args) => execFileSync('/usr/bin/python3', ['-B', '-c', code, ...args], { encoding: 'utf8' })
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const contract = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).workflowContract[toolName]

test('the workflow declares workspace authority and a serial CPU budget', () => {
  assert.equal(contract.toolName, toolName)
  assert.equal(contract.sideEffects, 'workspace_write')
  assert.equal(contract.authScope, 'workspace')
  assert.equal(contract.idempotent, false)
  assert.equal(contract.resourceClass, governance.workload)
  assert.equal(governance.cpuThreads, 1)
  assert.ok(governance.gdalCacheMiB > 0)
  assert.ok(contract.inputs.every(port => port.required && port.crsPolicy && port.unitPolicy))
  assert.ok(contract.outputs.every(port => port.crsPolicy && port.unitPolicy))
})

async function setup(t, makeInputs) {
  const root = mkdtempSync(join(tmpdir(), name + '-v8-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'assets'))
  mkdirSync(join(root, 'data'))
  mkdirSync(join(root, 'runs'))
  const stamp = path => ({ path, sha256: sha256(readFileSync(join(root, path))) })
  const asset = basename => stamp((basename === 'reflectance' ? 'data/' : 'assets/') + basename + '.tif')
  const inputs = makeInputs(root, asset)
  const declare = (path, content) => {
    writeFileSync(join(root, path), JSON.stringify(content))
    return stamp(path)
  }
  const approval = input => {
    const declaration = declare(input.path.replace(/\.tif$/u, '.json'), {
      schema_id: 'gis-harness/surface-reflectance-input@1.0', raster_ref: input.path, raster_sha256: input.sha256,
      quantity: 'SURFACE_REFLECTANCE', unit: '1', encoding: 'PHYSICAL_VALUES', pixel_qa: 'UNVERIFIED',
      source: 'fixture', license: 'MIT', sensor: 'fixture',
      roles: { red: { band: 1, wavelengths_nm: [610, 660] }, nir: { band: 2, wavelengths_nm: [800, 860] } },
    })
    return { ...input, declaration }
  }
  let registered
  const disposers = []
  const session = { id: 'session', header: { cwd: root } }
  const execution = { agent: { id: session.id, session }, callId: 'call', signal: AbortSignal.timeout(60000) }
  const policy = { resolve: () => ({ workspaceRoot: root, mode: 'workspace-write' }) }
  const ctx = {
    sessions: { get: id => id === session.id ? session : undefined },
    sandboxPolicy: policy,
    get: key => key === 'sandboxPolicy' ? policy : undefined,
    tools: { register: tool => { registered = tool; return () => { registered = undefined } } },
    effect: mount => disposers.push(mount()),
  }
  t.after(async () => {
    for (const dispose of disposers.reverse()) await dispose()
  })
  await apply(ctx, { workspaceRoot: root, assets: inputs.map(approval) })
  return { root, registered, execution, asset }
}

test('the registered tool publishes measured evidence and rejects pending reflectance scale', async t => {
  const { root, registered, execution, asset } = await setup(t, makeFixture)
  const args = { input: asset('reflectance').path, index: 'ndvi', bandMap: { red: 1, nir: 2 } }
  const invalid = { input: asset('bad').path }
  assert.equal(registered.name, toolName)
  await assert.rejects(registered.execute({ ...args, input: 'data/../bad.tif', output: 'runs/refused' }, execution), /INVALID_REQUEST/)
  await assert.rejects(registered.execute({ ...args, input: 'data/copy.tif', output: 'runs/refused' }, execution), /PATH_DENIED.*registered/)
  assert.match(registered.description, /call gis_extension_run_operator with capability_tag "rs\.spectral"/u)
  assert.match(registered.description, /extension_id[^.]+\. Forward snapshot_id[^,]+, map artifact paths to inputs by alias/u)
  for (const port of contract.inputs) assert.ok(Object.hasOwn(registered.parameters.properties, port.name))
  await assert.rejects(registered.execute({ ...args, ...invalid, output: 'runs/refused' }, execution), /UNIT_INVALID/)
  const decoded = { format: 'hdf5', value: { artifact_kind: 'geotiff', selectors: { variable: 'reflectance' } },
    files: [asset('reflectance')] }
  await assert.rejects(registered.execute({ ...args, input: { ...decoded, value: { artifact_kind: 'geoparquet' } }, output: 'runs/refused' }, execution),
    /INVALID_ARTIFACT_KIND/)
  await assert.rejects(registered.execute({ ...args, input: { ...decoded, files: [{ ...decoded.files[0], sha256: 'f'.repeat(64) }] },
    output: 'runs/refused' }, execution), /INPUT_CHANGED/)
  assert.deepEqual(readdirSync(join(root, 'runs')), [])

  const readFile = fsPromises.readFile
  const guard = t.mock.method(fsPromises, 'readFile', (path, ...options) => {
    assert.doesNotMatch(String(path), /[/\\]ndvi\.tif$/u, 'The host must hand off the raster by path')
    return readFile(path, ...options)
  })
  syncBuiltinESMExports()
  let result
  try {
    result = await registered.execute({ ...args, output: 'runs/verified' }, execution)
  } finally {
    guard.mock.restore()
    syncBuiltinESMExports()
  }
  assert.deepEqual(validateJsonSchemaValue(registered.output.schema, result), [])
  assert.ok(validateJsonSchemaValue(registered.output.schema, { ...result, verifiedFacts: 3 }).length)
  for (const port of contract.outputs) assert.equal(typeof result[port.name], 'string')
  const bytes = readFileSync(join(root, result.output.path))
  const hash = sha256(bytes)
  assert.equal(result.output.sha256, hash)
  assert.equal(result.output.sizeBytes, bytes.length)
  assert.equal(result.receiptVersion, 'gis.receipt.v2')
  assert.equal(result.tool, toolName)
  assert.equal(result.plugin, name)
  assert.equal(result.sessionId, execution.agent.session.id)
  assert.equal(result.callId, execution.callId)
  assert.ok(result.verifiedFacts.length)
  assert.ok(result.verifiedFacts.every(fact => fact.readbackHash === hash))
  const receipt = JSON.parse(readFileSync(join(root, 'runs/verified/receipt.json'), 'utf8'))
  assert.deepEqual(receipt.verifiedFacts, result.verifiedFacts)
  assert.deepEqual(receipt.output, result.output)
  assert.deepEqual(result.verifiedFacts.map(fact => fact.value), [4, 1])
  rasterReadback(root, result.output.path,
    "assert data[0, 0] == 3 and data[0, 2] == .5 and np.isnan(data[[0, 1], [1, 2]]).all()")
  await assert.rejects(registered.execute({ ...args, output: 'runs/verified' }, execution), /OUTPUT_CONFLICT/)
  assert.equal(sha256(readFileSync(join(root, result.output.path))), hash)
  const adopted = await registered.execute({ ...args, input: decoded, output: 'runs/decoded' }, execution)
  assert.deepEqual(validateJsonSchemaValue(registered.output.schema, adopted), [])
  assert.deepEqual(adopted.decodedSources, [{ ...decoded.files[0], format: decoded.format, artifact_kind: 'geotiff', metadata: decoded.value }])
  assert.deepEqual(adopted.verifiedFacts, result.verifiedFacts)
  assert.deepEqual(JSON.parse(readFileSync(join(root, adopted.receiptRef), 'utf8')).decodedSources, adopted.decodedSources)
})

function makeFixture(root, asset) {
  python(`
from pathlib import Path
import sys
import numpy as np
from osgeo import gdal, osr

gdal.UseExceptions()
gdal.SetConfigOption('GDAL_TIFF_INTERNAL_MASK', 'YES')
root = Path(sys.argv[1])
crs = osr.SpatialReference()
crs.ImportFromEPSG(32632)

def raster(name, data, dtype=gdal.GDT_Float32, unit='1', roles=None,
           marker=None, mask=False, scale=None, x=500000):
    layers = np.asarray(data)
    if layers.ndim == 2:
        layers = layers[None, :, :]
    count, height, width = layers.shape
    path = root / ('data' if name == 'reflectance' else 'assets') / (name + '.tif')
    with gdal.GetDriverByName('GTiff').Create(str(path), width, height, count, dtype) as dataset:
        dataset.SetSpatialRef(crs)
        dataset.SetGeoTransform((x, 30, 0, 4100000, 0, -30))
        dataset.SetMetadataItem('AREA_OR_POINT', 'Area')
        if mask:
            dataset.CreateMaskBand(gdal.GMF_PER_DATASET)
        for index, values in enumerate(layers, 1):
            band = dataset.GetRasterBand(index)
            band.SetUnitType(unit)
            if marker is not None:
                band.SetNoDataValue(marker)
            if scale is not None:
                band.SetScale(scale)
            if roles is not None:
                band.SetDescription(roles[index - 1])
            band.WriteArray(values)
        if mask:
            dataset.GetRasterBand(1).GetMaskBand().WriteArray(np.full((height, width), 255, dtype=np.uint8))

data = [[[-.25, 0, .25], [.5, .25, .25]], [[.5, 0, .75], [.5, .75, np.nan]]]
raster('reflectance', data, roles=['red', 'nir'], marker=float('nan'))
raster('bad', data, roles=['red', 'nir'], marker=float('nan'), scale=2)
`, root)
  return [asset('reflectance'), asset('bad')]
}

function rasterReadback(root, path, checks) {
  python(`
import sys
import numpy as np
from osgeo import gdal
gdal.UseExceptions()
with gdal.Open(sys.argv[1]) as dataset:
    assert dataset.RasterCount == 1
    assert dataset.GetGeoTransform() == (500000, 30, 0, 4100000, 0, -30)
    assert dataset.GetSpatialRef().GetAuthorityCode(None) == '32632'
    data = dataset.ReadAsArray()
${checks}
`, join(root, path))
}

test('a textured 4096² Float32 NDVI fits the production output budget', async t => {
  const { root, registered, execution } = await setup(t, makeTexturedFixture)
  const result = await registered.execute({
    input: 'assets/textured.tif', index: 'ndvi', bandMap: { red: 1, nir: 2 }, output: 'runs/textured',
  }, execution)
  const receipt = JSON.parse(readFileSync(join(root, result.receiptRef), 'utf8'))
  assert.equal(receipt.execution.limits.maxRasterOutputBytes, 80 * 2 ** 20)
  assert.deepEqual(result.dimensions, [4096, 4096])
  assert.equal(result.counts.valid, 4096 ** 2)
  assert.equal(receipt.qc.gdalReadback, 'PASS')
  assert.ok(result.output.sizeBytes > 20 * 2 ** 20 && result.output.sizeBytes <= 80 * 2 ** 20)
  t.diagnostic(JSON.stringify({ inputBytes: receipt.inputs[0].bytes, outputBytes: result.output.sizeBytes,
    valid: result.counts.valid, sha256: result.output.sha256, hostPeakRSSKiB: process.resourceUsage().maxRSS }))
})

function makeTexturedFixture(root) {
  const path = 'assets/textured.tif'
  const hash = python(`
from hashlib import file_digest
import sys
import numpy as np
from osgeo import gdal, osr

gdal.UseExceptions()
crs = osr.SpatialReference()
crs.ImportFromEPSG(32650)
rng = np.random.default_rng(32650)
with gdal.GetDriverByName('GTiff').Create(sys.argv[1], 4096, 4096, 2, gdal.GDT_Float32, options=['TILED=YES']) as ds:
    ds.SetSpatialRef(crs)
    ds.SetGeoTransform((500000, 30, 0, 4100000, 0, -30))
    for index, role in enumerate(('red', 'nir'), 1):
        band = ds.GetRasterBand(index)
        band.SetUnitType('1')
        band.SetDescription(role)
        for y in range(0, 4096, 256):
            band.WriteArray(rng.uniform(.02, .85, (256, 4096)).astype('float32'), 0, y)
with open(sys.argv[1], 'rb') as stream:
    print(file_digest(stream, 'sha256').hexdigest())
`, join(root, path))
  return [{ path, sha256: hash.trim() }]
}
