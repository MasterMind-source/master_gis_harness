/** Exercise the source plugin with real GIS sandbox execution and an external artifact readback. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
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

test('the registered tool publishes measured evidence and rejects duplicate acquisition timestamps', async t => {
  const root = mkdtempSync(join(tmpdir(), name + '-v8-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'assets'))
  mkdirSync(join(root, 'runs'))
  makeFixture(root)
  const stamp = path => ({ path, sha256: sha256(readFileSync(join(root, path))) })
  const asset = basename => stamp('assets/' + basename + '.tif')
  const declare = (basename, content) => {
    const path = 'assets/' + basename + '.json'
    writeFileSync(join(root, path), JSON.stringify(content))
    return stamp(path)
  }
  const epochs = [0, 1, 2].map(index => ({
    acquired: `202${index}-01-01T00:00:00Z`, source: 'fixture', license: 'MIT', mask_source: 'fixture',
    ndvi: asset('ndvi' + index), mask: asset('mask' + index),
  }))
  const approval = (label, observations) => {
    const declaration = declare(label, {
      schema_id: 'gis-harness/ndvi-series-input@1.0', quantity: 'NDVI', unit: '1', encoding: 'PHYSICAL_VALUES',
      mask_encoding: '1_INCLUDE_0_EXCLUDE_255_UNKNOWN', ndvi_method: 'fixture', alignmentStatus: 'UNVERIFIED', epochs: observations,
    })
    return { declaration, rasters: epochs.flatMap(({ ndvi, mask }) => [ndvi, mask]) }
  }
  const good = approval('series', [...epochs].reverse())
  const bad = approval('bad', [{ ...epochs[0], acquired: epochs[1].acquired }, ...epochs.slice(1)])
  const decoded = { ...epochs[0].ndvi, artifact_kind: 'geotiff', format: 'zarr',
    metadata: { acquired: epochs[0].acquired } }
  const withDecoded = ndvi => [{ ...epochs[0], ndvi }, ...epochs.slice(1)]
  const adoptedSeries = approval('decoded', withDecoded(decoded))
  const wrongKind = approval('wrong-kind', withDecoded({ ...decoded, artifact_kind: 'geoparquet' }))
  const wrongDigest = approval('wrong-digest', withDecoded({ ...decoded, sha256: 'f'.repeat(64) }))
  const config = { series: [good, bad, adoptedSeries, wrongKind, wrongDigest] }
  const args = { series_ref: good.declaration.path, min_observations: 3 }
  const invalid = { series_ref: bad.declaration.path }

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
  await apply(ctx, { workspaceRoot: root, ...config })
  assert.equal(registered.name, toolName)
  assert.match(registered.description, /call gis_extension_run_operator with capability_tag "rs\.time_series"/u)
  assert.match(registered.description, /extension_id[^.]+\. Forward snapshot_id[^,]+, map artifact paths to inputs by alias/u)
  for (const port of contract.inputs) assert.ok(Object.hasOwn(registered.parameters.properties, port.name))
  await assert.rejects(registered.execute({ ...args, ...invalid, output: 'runs/refused' }, execution), /DECLARATION_INVALID/)
  await assert.rejects(registered.execute({ ...args, series_ref: wrongKind.declaration.path, output: 'runs/refused' }, execution),
    /INVALID_ARTIFACT_KIND/)
  await assert.rejects(registered.execute({ ...args, series_ref: wrongDigest.declaration.path, output: 'runs/refused' }, execution),
    /INPUT_CHANGED/)
  assert.deepEqual(readdirSync(join(root, 'runs')), [])

  const result = await registered.execute({ ...args, output: 'runs/verified' }, execution)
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
  assert.equal(result.sessionId, session.id)
  assert.equal(result.callId, execution.callId)
  assert.ok(result.verifiedFacts.length)
  assert.ok(result.verifiedFacts.every(fact => fact.readbackHash === hash))
  const receipt = JSON.parse(readFileSync(join(root, 'runs/verified/receipt.json'), 'utf8'))
  assert.deepEqual(receipt.verifiedFacts, result.verifiedFacts)
  assert.deepEqual(receipt.output, result.output)
  assert.deepEqual(result.verifiedFacts.map(fact => fact.value), [4, 2])
  assert.deepEqual(result.observationHistogram, [2, 0, 0, 4])
  rasterReadback(root, result.countRaster, "assert data.tolist() == [[3, 3, 0], [3, 3, 0]]")
  rasterReadback(root, result.output.path, "assert np.allclose(data[:, :2], .25, atol=.001) and np.isnan(data[:, 2]).all()")
  await assert.rejects(registered.execute({ ...args, output: 'runs/verified' }, execution), /OUTPUT_CONFLICT/)
  assert.equal(sha256(readFileSync(join(root, result.output.path))), hash)
  const adopted = await registered.execute({ ...args, series_ref: adoptedSeries.declaration.path, output: 'runs/decoded' }, execution)
  assert.deepEqual(validateJsonSchemaValue(registered.output.schema, adopted), [])
  assert.deepEqual(adopted.decodedSources, [decoded])
  assert.deepEqual(adopted.verifiedFacts, result.verifiedFacts)
  assert.deepEqual(JSON.parse(readFileSync(join(root, adopted.receiptRef), 'utf8')).decodedSources, adopted.decodedSources)
})

function makeFixture(root) {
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
    path = root / 'assets' / (name + '.tif')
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

for index, value in enumerate((-.25, 0, .25)):
    raster('ndvi' + str(index), np.full((2, 3), value))
    raster('mask' + str(index), [[1, 1, 0], [1, 1, 255]], gdal.GDT_Byte, '')
`, root)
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
