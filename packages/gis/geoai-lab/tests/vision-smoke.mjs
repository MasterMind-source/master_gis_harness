/** Opt-in CUDA acceptance through the actual broker, monitor and isolated OCI worker. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BatchQueue } from '../../../schedule/schedule/src/batch-queue.ts'
import { approvedTrainer, driverRegistry, reviewedGpu, scoreHoldout } from '../src/trainer.ts'

const [id, exportFormat, precision] = process.argv.slice(2)
const sha = data => createHash('sha256').update(data).digest('hex')
const query = fields => execFileSync('nvidia-smi', [fields, '--format=csv,noheader,nounits'], { encoding: 'utf8' }).trim()
const inventory = query('--query-gpu=uuid,memory.used,memory.free')
const processes = query('--query-compute-apps=gpu_uuid,pid')
console.log({ inventory, processes })
const vramBudgetMiB = 1536
const [uuid] = inventory.split('\n').map(line => line.split(', ')).find(([gpu, , free]) =>
  Number(free) > vramBudgetMiB * 2 && !processes.includes(gpu)) ?? []
assert.ok(uuid, 'No idle device with enough headroom')
assert.equal(execFileSync('docker', ['image', 'inspect', '--format={{.Id}}', 'gis-oci-gpu:v7'], { encoding: 'utf8' }).trim(), reviewedGpu.image)
assert.ok(process.env.GIS_RESOURCE_BROKER_DB)
const root = mkdtempSync(join(tmpdir(), 'gis-driver-'))
const task = randomUUID()
const directory = join(root, task)
mkdirSync(directory, { mode: 0o700 })
console.log({ directory })
mkdirSync(join(directory, 'assets'))
mkdirSync(join(directory, 'eval'))
const family = driverRegistry[id]
const regression = id === 'pytorch_pixel_regression'
const tileSize = regression ? 256 : 64
const assetSha256 = {}
function array(name, mask = false) {
  const path = 'assets/' + name + '.npy'
  const intensity = id === 'pytorch_change_detection' && !name.endsWith('-after') ? 0 : 200
  const bytes = execFileSync('python3', ['-B', '-c', `
import io, numpy as np, sys
data = np.zeros((64, 64) if ${mask ? 'True' : 'False'} else (3, 64, 64), dtype=np.uint8)
data[..., 16:48, 16:48] = ${mask ? 1 : intensity}
data[..., 0, 0] = ${mask ? 0 : Object.keys(assetSha256).length}
buffer = io.BytesIO()
np.save(buffer, data, allow_pickle=False)
sys.stdout.buffer.write(buffer.getvalue())
`])
  writeFileSync(join(directory, path), bytes)
  assetSha256[path] = sha(bytes)
  return path
}
function freezeRegression() {
  assert.equal(exportFormat, 'onnx')
  assert.equal(precision, 'fp16')
  assert.equal(execFileSync('docker', ['image', 'inspect', '--format={{.Id}}', 'gis-oci-eval:v7'],
    { encoding: 'utf8' }).trim(), reviewedGpu.evaluationImage)
  const code = join(root, 'code')
  cpSync(join(import.meta.dirname, '../python/gis_geoai_kit'), join(code, 'gis_geoai_kit'), { recursive: true })
  cpSync(join(import.meta.dirname, 'pixel_regression_fixture.py'), join(code, 'fixture.py'))
  mkdirSync(join(directory, 'holdout'))
  execFileSync('docker', ['run', '--rm', '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL',
    '--user=' + process.getuid() + ':' + process.getgid(), '--tmpfs=/input:mode=1777', '--tmpfs=/tmp:mode=1777',
    '--memory=1g', '--memory-swap=1g', '-v', code + ':/code:ro,Z', '-v', directory + ':/output:rw,Z',
    'gis-oci-sci:v9', 'python3', '-B', '/code/fixture.py'])
  for (const name of readdirSync(directory).filter(name => name.startsWith('eval-'))) {
    const path = name.startsWith('eval-holdout-') ? 'holdout/' + name.slice(13) : 'eval/' + name.slice(5)
    renameSync(join(directory, name), join(directory, path))
  }
  const manifest = readFileSync(join(directory, 'eval/vision-fit.json'))
  Object.assign(assetSha256, JSON.parse(manifest).assetSha256)
  assert.equal(Object.keys(assetSha256).length, 7)
  assert.equal(assetSha256['eval/val-windows.json'], sha(readFileSync(join(directory, 'eval/val-windows.json'))))
  return manifest
}

function freezeScenes() {
  const scenes = ['train', 'val'].map(split => {
    const rasters = [array(split)]
    if (id === 'pytorch_change_detection') rasters.push(array(split + '-after'))
    const tile = { col: 0, row: 0, width: tileSize, height: tileSize, padding: [0, 0, 0, 0] }
    if (id === 'yolo11') tile.objects = [{ label: '0', geometry: { type: 'Polygon',
      coordinates: [[[16, 16], [48, 16], [48, 48], [16, 48], [16, 16]]] } }]
    return { id: split, split, rasters, mask: id === 'yolo11' ? null : array(split + '-mask', true),
      width: tileSize, height: tileSize, tiles: [tile] }
  })
  const splitSha256 = sha(JSON.stringify(scenes.map(({ id, split }) => ({ id, split }))))
  const manifest = JSON.stringify({ task: family.task, tileSize, scenes, splitSha256 })
  writeFileSync(join(directory, 'eval/vision-fit.json'), manifest)
  return manifest
}
const manifest = regression ? freezeRegression() : freezeScenes()
const holdout = regression && JSON.parse(readFileSync(join(directory, 'eval/vision-holdout.json')))
const queue = new BatchQueue(root, async () => assert.fail('No scheduled batch'))
try {
  const trainer = approvedTrainer({
    root, image: reviewedGpu.image, trainerSha256: reviewedGpu.vision, timeoutMs: 90000,
    monitoring: { pollMs: 100, heartbeatMs: 10000, minFreeBytes: 1, budgetMicros: 0, perCallMicros: 1,
      cooldownMs: 5000, intervalMs: 60000, timeoutMs: 1000, trendEpochs: 3, minGain: 0.01 },
    batches: { watchTraining: (options, source) => queue.training.watch(options, source) },
    report: event => console.log(event),
  })
  await trainer.run({
    status: 'APPROVED_TRAINER_SOFT_BUDGET', trainerSha256: reviewedGpu.vision, allocatorFraction: .25,
    nvmlLimitBytes: vramBudgetMiB * 2 ** 20, nvmlPollMs: 25, cgroupRamBytes: 3 * 2 ** 30, swapBytes: 0,
    mountTestVolume: false, onOvershootOrOom: 'KILL_TREE_IMMEDIATELY', onMonitorLoss: 'QUARANTINE_DEVICE',
    releaseAfter: 'NVML_CONTEXT_ZERO', driver: {
      id, ...family, backend: 'cuda', uuid, tileManifest: 'eval/vision-fit.json', manifestSha256: sha(manifest),
      assetSha256, splitSha256: JSON.parse(manifest).splitSha256, seed: 42, batchSize: 1, precision,
      ...(regression ? { unit: 'm', gradAccumSteps: 4, amp: true, epochs: 3, maxSteps: 6 }
        : { gradientAccumulation: 1, epochs: 1, maxSteps: 1 }),
      tileSize, exportFormat, vramBudgetMiB,
    },
  }, task, AbortSignal.timeout(110000))
  const published = join(directory, 'published')
  const bytes = name => readFileSync(join(published, name))
  const read = name => JSON.parse(bytes(name))
  const result = read('result.json')
  const receipt = read('receipt.json')
  const { files, splitSha256 } = read('manifest.json')
  assert.equal(splitSha256, JSON.parse(manifest).splitSha256)
  assert.equal(result.splitSha256, splitSha256)
  assert.equal(result.uuid, uuid)
  assert.equal(result.steps, regression ? 6 : 1)
  assert.equal(receipt.output.sha256, sha(bytes('manifest.json')))
  assert.equal(receipt.verifiedFacts[0].readbackHash, receipt.output.sha256)
  assert.equal(receipt.verifiedFacts[0].value, files.length)
  assert.deepEqual(readdirSync(published).sort(), ['manifest.json', 'metrics.jsonl', 'receipt.json', 'result.json',
    ...exportFormat === 'json' ? [] : ['model.' + exportFormat]].sort())
  for (const { path, sha256, sizeBytes } of files) {
    assert.equal(sha(bytes(path)), sha256)
    assert.equal(bytes(path).length, sizeBytes)
  }
  console.log(JSON.stringify({ result, files, receipt }))
  if (regression) {
    assert.equal(result.opset, 17)
    assert.equal(result.unit, holdout.unit)
    assert.equal(result.testVisible, false)
    const model = { path: 'published/model.onnx', sha256: result.sha256['model.onnx'] }
    const publication = { path: 'published/manifest.json', sha256: receipt.output.sha256 }
    const score = await scoreHoldout({ root: directory, model, manifest: publication, ...holdout }, AbortSignal.timeout(120000))
    assert.equal(score.splitSha256, holdout.holdout.split.sha256)
    assert.equal(score.manifestSha256, receipt.output.sha256)
    console.log(JSON.stringify(score))
    assert.equal(score.uniqueValidPixels, 318 ** 2 - 94 ** 2)
    assert.equal(score.pearsonRStatus, 'ok')
    assert.equal(score.unit, 'm')
  }
} finally {
  await queue.close()
  const db = new DatabaseSync(process.env.GIS_RESOURCE_BROKER_DB, { readOnly: true })
  const row = db.prepare('SELECT * FROM resource_leases WHERE gpu_device_uuid=? AND owner_pid=? ORDER BY lease_generation DESC LIMIT 1')
    .get(uuid, process.pid)
  db.close()
  console.log(row)
  assert.equal(row?.state, 'settled')
  assert.ok(row.heartbeat_at > row.started_at)
  const evidence = JSON.parse(row.reconcile_evidence_json)
  assert.equal(evidence.verified, true)
  assert.equal(evidence.telemetry.uuid, uuid)
  assert.deepEqual(evidence.telemetry.computePids, [])
  assert.ok(evidence.telemetry.usedVramMiB <= row.gpu_baseline_vram_mib + 16)
  if (row.outcome === 'completed') {
    const { peakVramBytes } = JSON.parse(row.observed_json)
    assert.ok(peakVramBytes > 0 && peakVramBytes < vramBudgetMiB * 2 ** 20)
  }
}
