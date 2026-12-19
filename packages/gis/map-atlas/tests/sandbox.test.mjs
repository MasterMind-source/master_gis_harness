/** Exercise both workers through L1_BWRAP with real readback and exclusive publication. */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { atlasFilename } from '../src/spec.ts'

const python = '/usr/bin/python3'
const gis = new URL('../../', import.meta.url)
const path = name => fileURLToPath(new URL(name, gis))
const runner = path('sandbox-runner/host/runner.py')
const resources = ['map-layout/src/print_worker.py', 'map-layout/src/files.py',
  'map-styling/src/safe_xml.py', 'map-labeling/src/labeling.py'].map(path)
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

async function transaction(root, worker, request, inputs, destination) {
  const child = spawn(python, ['-I', '-B', '-u', runner], {
    cwd: root, env: { PATH: process.env.PATH }, stdio: ['pipe', 'pipe', 'ignore'],
  })
  const settled = new Promise(resolve => child.on('close', resolve))
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  async function receive() {
    const { value, done } = await lines.next()
    assert.equal(done, false)
    const reply = JSON.parse(value)
    assert.equal(reply.error, undefined, JSON.stringify(reply))
    return reply
  }
  function send(value) {
    child.stdin.write(JSON.stringify(value) + '\n')
    return receive()
  }
  try {
    await send({ root, worker: path(worker), resources, inputs, destination, python, mode: 'L1_BWRAP', engine: 'docker',
      cpuThreads: 1, gdalCacheMiB: 64, inputBytes: 8 * 2 ** 20, memoryBytes: 3 * 2 ** 30,
      outputBytes: 48 * 2 ** 20, stdoutBytes: 64 * 1024 })
    const ready = await receive()
    const content = JSON.stringify(request)
    await writeFile(join(ready.folder, 'input', 'request.json'), content, { flag: 'wx', mode: 0o400 })
    const generated = { 'request.json': digest(content) }
    const { stdout, outputs } = await send({ op: 'run', generated, args: [], request: {} })
    const result = JSON.parse(stdout)
    assert.equal(result.error, undefined, JSON.stringify(result))
    await send({ op: 'run', readback: true, generated, args: [], request: {} })
    if (destination) {
      const expected = Object.fromEntries(Object.entries(outputs).map(([name, record]) => [name, record.sha256]))
      assert.deepEqual(await send({ op: 'validate', expected }), { ready: true })
      assert.deepEqual(await send({ op: 'commit' }), { done: true })
    } else {
      assert.deepEqual(await send({ op: 'close' }), { done: true })
    }
    return { result, inputs: ready.inputs, outputs }
  } finally {
    child.stdin.end()
    await settled
  }
}

test('sandbox publishes labeling QML and a pinned multi-page atlas with no staging residue', { timeout: 30000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'gis-labeling-atlas-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'runs'))
  const version = execFileSync(python, ['-I', '-B', '-c', 'from qgis.core import Qgis; print(Qgis.QGIS_VERSION)'],
    { cwd: root, encoding: 'utf8' }).trim()
  const runtime = { qgisPrefix: '/usr', qgisVersion: version, outputBytes: 48 * 2 ** 20 }
  const layer = { id: 'areas', title: 'Areas', alias: 'areas.geojson' }
  const source = {
    type: 'FeatureCollection',
    features: [0, 3].map((x, i) => ({
      type: 'Feature', id: i + 1, properties: { name: ['北京', '上海'][i] },
      geometry: { type: 'Polygon', coordinates: [[[x, 0], [x + 1, 0], [x + 1, 1], [x, 1], [x, 0]]] },
    })),
  }
  await writeFile(join(root, 'areas.geojson'), JSON.stringify(source))
  const sourceInput = { name: layer.alias, path: layer.alias, maxBytes: 16000 }
  const labeling = await transaction(root, 'map-labeling/src/label_worker.py', {
    ...runtime, layers: [{ ...layer, obstacleWeight: 0, labels: {
      field: 'name', placement: 'polygon', sizePt: 10, priority: 5, spacingMm: 1, color: '#303030',
      halo: { color: '#ffffff', widthMm: 0.6 },
    } }],
    preview: { width: 680, height: 320, dpi: 150, crs: 'EPSG:4326', extent: [-1, -1, 5, 2] },
  }, [sourceInput], { path: 'runs/labeling', directory: true, files: ['labels.png', 'labels-areas.qml'] })
  assert.equal(labeling.result.placedCount, 2)
  assert.equal(labeling.result.overlapCount, 0)
  const qml = 'labels-areas.qml'
  const qmlPath = join('runs/labeling', qml)
  assert.equal(digest(await readFile(join(root, qmlPath))), labeling.outputs[qml].sha256)

  const atlas = {
    ...runtime, layers: [{ ...layer, labelingAlias: qml }],
    spec: {
      coverageLayer: 'areas', pageName: '"name"', crs: 'EPSG:3857',
      page: { width: 110, height: 85, dpi: 150 },
      main: { x: 3, y: 12, width: 103, height: 69, layers: ['areas'] },
      index: { x: 74, y: 14, width: 29, height: 22, layers: ['areas'], extent: [-300000, -250000, 850000, 350000] },
      scale: { mode: 'margin', percent: 12 }, formats: ['png', 'geopdf'],
    },
  }
  const inputs = [sourceInput, { name: qml, path: qmlPath, maxBytes: 4 * 2 ** 20 }]
  const plan = await transaction(root, 'map-atlas/src/atlas_worker.py', { ...atlas, operation: 'plan' }, inputs)
  assert.deepEqual(plan.result.pages.map(page => page.pageName), ['北京', '上海'])
  const files = plan.result.pages.flatMap(page => atlas.spec.formats.map(format => atlasFilename(page.pageIndex, format)))
  const product = await transaction(root, 'map-atlas/src/atlas_worker.py', { ...atlas, operation: 'export' },
    inputs.map(input => ({ ...input, sha256: plan.inputs[input.name].sourceSha256 })),
    { path: 'runs/atlas', directory: true, files: ['atlas.json', ...files] })
  const manifest = JSON.parse(product.result.manifest)
  assert.deepEqual(manifest.pages.flatMap(page => page.files.map(file => file.file)), files)
  assert.equal(manifest.pages.length, 2)
  for (const page of manifest.pages) {
    for (const file of page.files) {
      const bytes = await readFile(join(root, 'runs/atlas', file.file))
      assert.equal(bytes.length, file.bytes)
      assert.equal(digest(bytes), file.sha256)
    }
  }
  assert.deepEqual((await readdir(root)).sort(), ['areas.geojson', 'runs'])
  assert.deepEqual((await readdir(join(root, 'runs'))).sort(), ['atlas', 'labeling'])
})
