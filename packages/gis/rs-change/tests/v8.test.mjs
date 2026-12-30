/** Exercise the source plugin with real GIS sandbox execution and an external artifact readback. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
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

test('the registered tool publishes measured evidence and rejects an unknown comparison-mask code', async t => {
  const root = mkdtempSync(join(tmpdir(), name + '-v8-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'assets'))
  mkdirSync(join(root, 'data'))
  mkdirSync(join(root, 'runs'))
  makeFixture(root)
  const stamp = path => ({ path, sha256: sha256(readFileSync(join(root, path))) })
  const asset = basename => stamp((basename === 'mask' ? 'data/' : 'assets/') + basename + '.tif')
  const declare = (basename, content) => {
    const path = 'assets/' + basename + '.json'
    writeFileSync(join(root, path), JSON.stringify(content))
    return stamp(path)
  }
  const before = asset('before')
  const after = asset('after')
  const epoch = (input, acquired) => ({
    raster_ref: input.path, raster_sha256: input.sha256, acquired, source: 'fixture', license: 'MIT',
  })
  const pair = label => {
    const mask = asset(label)
    const declaration = declare(label, {
      schema_id: 'gis-harness/two-date-ndvi-input@1.0', quantity: 'NDVI', unit: '1', encoding: 'PHYSICAL_VALUES',
      sensor: 'fixture', product: 'fixture', ndvi_method: 'fixture', alignmentStatus: 'UNVERIFIED',
      before: epoch(before, '2020-01-01'), after: epoch(after, '2021-01-01'),
      mask: { raster_ref: mask.path, raster_sha256: mask.sha256, source: 'fixture', license: 'MIT',
        encoding: '1_INCLUDE_0_EXCLUDE_255_UNKNOWN' },
    })
    return { before, after, mask, declaration }
  }
  const config = { pairs: [pair('mask'), pair('bad')] }
  const args = { before: before.path, after: after.path, mask: asset('mask').path,
    negative_threshold: -.25, positive_threshold: .125 }
  const invalid = { mask: asset('bad').path }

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
  await assert.rejects(registered.execute({ ...args, mask: 'data/../bad.tif', output: 'runs/refused' }, execution), /INVALID_REQUEST/)
  await assert.rejects(registered.execute({ ...args, mask: 'data/copy.tif', output: 'runs/refused' }, execution), /PATH_DENIED.*registered/)
  assert.match(registered.description, /call gis_extension_run_operator with capability_tag "rs\.change"/u)
  assert.match(registered.description, /extension_id[^.]+\. Forward snapshot_id[^,]+, map artifact paths to inputs by alias/u)
  for (const port of contract.inputs) assert.ok(Object.hasOwn(registered.parameters.properties, port.name))
  await assert.rejects(registered.execute({ ...args, ...invalid, output: 'runs/refused' }, execution), /MASK_VALUE_INVALID/)
  const decoded = { artifact_kind: 'geotiff', files: [before], format: 'cog', metadata: { acquired: '2020-01-01' } }
  await assert.rejects(registered.execute({ ...args, before: { ...decoded, artifact_kind: 'geoparquet' }, output: 'runs/refused' }, execution),
    /INVALID_ARTIFACT_KIND/)
  await assert.rejects(registered.execute({ ...args, before: { ...decoded, files: [{ ...before, sha256: 'f'.repeat(64) }] },
    output: 'runs/refused' }, execution), /INPUT_CHANGED/)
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
  assert.deepEqual(result.verifiedFacts.map(fact => fact.value), [4, -.25, .5])
  assert.deepEqual(result.counts, { negative: 0, between: 2, positive: 2, valid: 4,
    maskExcluded: 1, maskUnknown: 1, invalidInput: 0 })
  rasterReadback(root, result.output.path,
    "assert data[0].tolist() == [-0.25, 0.125, 0.5] and np.isnan(data[1, :2]).all()")
  rasterReadback(root, result.classRaster, "assert data.tolist() == [[2, 3, 3], [0, 255, 2]]")
  await assert.rejects(registered.execute({ ...args, output: 'runs/verified' }, execution), /OUTPUT_CONFLICT/)
  assert.equal(sha256(readFileSync(join(root, result.output.path))), hash)
  const adopted = await registered.execute({ ...args, before: decoded, output: 'runs/decoded' }, execution)
  assert.deepEqual(validateJsonSchemaValue(registered.output.schema, adopted), [])
  assert.deepEqual(adopted.decodedSources, [{ ...before, artifact_kind: 'geotiff', format: decoded.format, metadata: decoded.metadata }])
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
    path = root / ('data' if name == 'mask' else 'assets') / (name + '.tif')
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

raster('before', [[0, 0, 0], [0, 0, 0]])
raster('after', [[-.25, .125, .5], [.25, -.5, 0]])
raster('mask', [[1, 1, 1], [0, 255, 1]], gdal.GDT_Byte, '')
raster('bad', [[2, 1, 1], [0, 255, 1]], gdal.GDT_Byte, '')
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

test('registered data red/NIR pairs publish a transition file only with the declared mask and numeric cutoff', async t => {
  const root = mkdtempSync(join(tmpdir(), 'rs-pair-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const dir of ['data', 'runs']) mkdirSync(join(root, dir))
  python(`
from osgeo import gdal, osr
import sys
gdal.UseExceptions()
srs = osr.SpatialReference()
srs.ImportFromEPSG(32632)
for name, values in [('before', (3, 1)), ('after', (1, 3)), ('mask', (1,))]:
    with gdal.GetDriverByName('GTiff').Create(sys.argv[1]+'/data/'+name+'.tif',2,1,len(values),gdal.GDT_Byte) as ds:
        ds.SetSpatialRef(srs)
        ds.SetGeoTransform((500000,30,0,4100000,0,-30))
        for i, value in enumerate(values, 1):
            ds.GetRasterBand(i).Fill(value)
`, root)
  const declaration = 'data/pair.json'
  writeFileSync(join(root, declaration), JSON.stringify({ red: 1, nir: 2, resampling: 'nearest' }))
  const inputs = ['data/before.tif', 'data/after.tif', 'data/mask.tif', declaration]
  const pair = Object.fromEntries(['before', 'after', 'mask', 'declaration'].map((role, i) =>
    [role, { path: inputs[i], sha256: sha256(readFileSync(join(root, inputs[i]))) }]))
  const session = { id: 'session', header: { cwd: root } }
  const exec = { agent: { id: session.id, session }, callId: 'pair', signal: AbortSignal.timeout(60000) }
  const policy = { resolve: () => ({ workspaceRoot: root, mode: 'workspace-write' }) }
  let tool
  const disposers = []
  t.after(async () => { for (const dispose of disposers.reverse()) await dispose() })
  await apply({ sessions: { get: () => session }, sandboxPolicy: policy,
    get: key => key === 'sandboxPolicy' ? policy : undefined,
    tools: { register(row) { tool = row; return () => {} } },
    effect: mount => disposers.push(mount()),
  }, { workspaceRoot: root, pairs: [pair] })
  const composite = { inputs, output: 'runs/change.tif', options: { threshold: 0 } }
  const run = patch => tool.execute({ composite: { ...composite, ...patch } }, exec)
  const schema = tool.parameters.properties.composite
  assert.equal(schema.properties.inputs.minItems, 4)
  assert.deepEqual(schema.properties.options.required, ['threshold'])
  for (const patch of [{ output: 'runs/change' }, { output: 'runs/../escape.tif' }, { inputs: inputs.slice(0, 3) },
    { options: {} }, { options: { threshold: { low: -0.1, high: 0.1 } } }]) {
    await assert.rejects(run(patch), /INVALID_REQUEST.*runs\/name.tif/)
  }
  await assert.rejects(run({ inputs: [inputs[1], inputs[0], ...inputs.slice(2)] }), { code: 'PATH_DENIED' })
  assert.deepEqual(readdirSync(join(root, 'runs')), [])
  const result = await run({})
  assert.equal(result.readback.lowHigh, 2)
  assert.equal(result.output.sha256, sha256(readFileSync(join(root, composite.output))))
  writeFileSync(join(root, declaration), '{}')
  await assert.rejects(run({ output: 'runs/changed.tif' }), { code: 'APPROVAL_DIGEST_MISMATCH' })
})
