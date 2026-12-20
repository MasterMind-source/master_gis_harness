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

test('the registered tool publishes measured evidence and rejects a scaled template', async t => {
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
  const scene = asset('scene')
  const approval = label => {
    const template = asset(label)
    const declaration = declare(label, {
      schema_id: 'gis-harness/landsat-template-input@1.0', product_family: 'LANDSAT_C2_L2_SR',
      band: 'SR_B4', unit: 'DN', acquired: '2020-01-01T00:00:00Z', sensor: 'LANDSAT_8_OLI',
      product: 'fixture', source: 'fixture', license: 'MIT', template_origin: 'fixture',
      radiometry: 'UNSCALED_SR_DN', quality_encoding: '255_INCLUDE_0_EXCLUDE_OR_UNKNOWN',
      quality_source: 'fixture', target_label: 'test', scene, template,
    })
    return { declaration, scene, template }
  }
  const good = approval('template')
  const bad = approval('bad')
  const config = { inputs: [good, bad] }
  const args = { input: good.declaration.path, maxMeanDifferenceDn: 0, overlapPercent: 0 }
  const invalid = { input: bad.declaration.path }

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
  for (const port of contract.inputs) assert.ok(Object.hasOwn(registered.parameters.properties, port.name))
  await assert.rejects(registered.execute({ ...args, ...invalid, output: 'runs/refused' }, execution), /BAND_INVALID/)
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
  assert.equal(result.verifiedFacts[0].value, 1)
  assert.equal(bytes.toString(),
    'detection_id,x_min,y_min,x_max_exclusive,y_max_exclusive,sum_abs_dn\n1,1,2,4,5,0\n')
  await assert.rejects(registered.execute({ ...args, output: 'runs/verified' }, execution), /OUTPUT_CONFLICT/)
  assert.equal(sha256(readFileSync(join(root, result.output.path))), hash)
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

template = np.arange(11, 20, dtype=np.uint16).reshape(3, 3)
scene = np.full((7, 7), 100, dtype=np.uint16)
scene[2:5, 1:4] = template
raster('scene', scene, gdal.GDT_UInt16, 'DN', marker=0, mask=True)
raster('template', template, gdal.GDT_UInt16, 'DN', marker=0, mask=True)
raster('bad', template, gdal.GDT_UInt16, 'DN', marker=0, mask=True, scale=2)
`, root)
}
