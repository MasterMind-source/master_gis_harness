/** Driver admission, host-only CPU publication and script isolation. */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { apply } from '../src/index.ts'
import { pixelRegression } from '../src/driver-registry.ts'
import { approvedTrainer, driverRegistry, reviewedGpu, trainerConfig } from '../src/trainer.ts'

const sha = data => createHash('sha256').update(data).digest('hex')
const gpu = {
  status: 'APPROVED_TRAINER_SOFT_BUDGET', trainerSha256: reviewedGpu.vision, allocatorFraction: .5,
  nvmlLimitBytes: 2 ** 30, nvmlPollMs: 50, cgroupRamBytes: 2 ** 30, swapBytes: 0, mountTestVolume: false,
  onOvershootOrOom: 'KILL_TREE_IMMEDIATELY', onMonitorLoss: 'QUARANTINE_DEVICE', releaseAfter: 'NVML_CONTEXT_ZERO',
}
const digest = sha('asset')
const driver = {
  id: 'pytorch_segmentation', ...driverRegistry.pytorch_segmentation, uuid: 'GPU-' + randomUUID(),
  backend: 'cuda', precision: 'fp16', batchSize: 1, gradientAccumulation: 2, seed: 42, epochs: 2, maxSteps: 1,
  vramBudgetMiB: 1024, tileSize: 512, exportFormat: 'safetensors', tileManifest: 'eval/vision-fit.json',
  manifestSha256: digest, splitSha256: digest, assetSha256: { 'assets/a.npy': digest, 'assets/b.npy': digest },
}

test('each vision family accepts only its matching parameters and bounded data-only exports', () => {
  for (const [id, precision, exportFormat] of [
    ['yolo11', 'bf16', 'onnx'], ['pytorch_segmentation', 'fp32', 'safetensors'], ['pytorch_change_detection', 'fp16', 'json'],
  ]) {
    const params = { ...driver, id, ...driverRegistry[id], precision, exportFormat }
    assert.deepEqual(trainerConfig.parse({ ...gpu, driver: params }).driver, params)
  }
  for (const patch of [
    { id: 'custom' }, { id: 'yolo11' }, { framework: 'pickle' }, { task: 'object_detection' },
    { backbone: 'model.pt' }, { script: 'pass' }, { weights: 'model.pkl' }, { backend: 'mps' }, { uuid: '0' },
    { isolationTier: 'hw_mig' }, { uuid: driver.uuid + ',other' }, { precision: 'int8' }, { batchSize: 0 },
    { gradientAccumulation: 1.5 }, { tileSize: 100 }, { seed: -1 }, { epochs: 501 }, { maxSteps: 0 },
    { vramBudgetMiB: 1025 }, { vramBudgetMiB: NaN }, { exportFormat: 'joblib' }, { manifestSha256: 'x' },
    { tileManifest: '../fit.json' }, { assetSha256: { ...driver.assetSha256, 'assets/../test.npy': digest } },
  ]) assert.equal(trainerConfig.safeParse({ ...gpu, driver: { ...driver, ...patch } }).success, false, JSON.stringify(patch))
})

test('pixel regression admits only the reviewed backbone, losses, ONNX and digest-bound validation windows', async () => {
  const id = 'pytorch_pixel_regression'
  const { uuid, backend, seed, epochs, maxSteps, vramBudgetMiB, manifestSha256 } = driver
  const input = { id, ...driverRegistry[id], uuid, backend, seed, epochs, maxSteps, vramBudgetMiB,
    manifestSha256, splitSha256: digest, unit: 'm/s', tileManifest: 'eval/vision-fit.json',
    assetSha256: Object.fromEntries(pixelRegression.fitPaths.map(path => [path, digest])) }
  const parse = driver => trainerConfig.parse({ ...gpu, driver }).driver
  assert.deepEqual(parse(input), { ...input, tileSize: 256, batchSize: 1, gradAccumSteps: 4,
    amp: true, precision: 'fp16', loss: 'huber', exportFormat: 'onnx' })
  for (const loss of ['l1', 'mse', 'huber']) assert.equal(parse({ ...input, loss }).loss, loss)
  const { 'eval/train-mask.npy': _mask, ...missing } = input.assetSha256
  for (const patch of [
    { id: 'user_regression' }, { task: 'semantic_segmentation' }, { framework: 'tensorflow' },
    { backbone: 'small_fcn_v2' }, { arch: 'small_fcn_v1' }, { loss: 'torch.nn.MSELoss()' },
    { loss: 'smooth_l1' }, { unit: undefined }, { unit: ' m' }, { unit: 'm\n' }, { amp: false },
    { precision: 'fp32' }, { gradAccumSteps: 0 }, { gradientAccumulation: 1 },
    { exportFormat: 'safetensors' }, { exportFormat: 'json' }, { script: 'import torch' },
    { assetSha256: missing }, { splitSha256: undefined }, { splitSha256: 'bad' },
    { assetSha256: { ...input.assetSha256, 'holdout/rasters.npy': digest } },
  ]) assert.equal(trainerConfig.safeParse({ ...gpu, driver: { ...input, ...patch } }).success, false, JSON.stringify(patch))
  const trainer = approvedTrainer({ image: reviewedGpu.image, trainerSha256: reviewedGpu.vision, root: tmpdir(), timeoutMs: 10000 })
  const cancelled = AbortSignal.abort()
  await assert.rejects(trainer.run({ ...gpu, driver: parse(input) }, randomUUID(), cancelled), cancelled.reason)
})

test('the host rejects scripts, borrowed pins and ambiguous selections before GPU admission', async () => {
  const host = { image: reviewedGpu.image, trainerSha256: reviewedGpu.vision, timeoutMs: 10000, root: tmpdir() }
  const trainer = approvedTrainer(host)
  for (const patch of [{ script: 'import torch' }, { driver: { ...driver, code: 'pass' } },
    { trainerSha256: reviewedGpu.linear_binary }, { gpuDeviceUuid: driver.uuid }, { driver: undefined }]) {
    await assert.rejects(trainer.run({ ...gpu, driver, ...patch }, randomUUID(), AbortSignal.timeout(1000)),
      { code: 'BLOCKED_NO_HW_VRAM_ISOLATION' })
  }
})

test('geoai.run_python denies GPU requests even with a live grant and hides devices from reviewed code', async t => {
  const root = mkdtempSync(join(tmpdir(), 'gis-script-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'runs'))
  const session = { id: 'test-session', header: { cwd: root } }
  const context = { agent: { id: session.id, session }, callId: 'one', signal: AbortSignal.timeout(15000) }
  let tool, review
  await apply({
    provide(_key, value) { review = value },
    sessions: { get: () => session },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: root }) },
    effect: register => t.after(register()),
    tools: { register(value) { tool = value; return () => {} } },
  }, { workspaceRoot: root, inputBytes: 4096, outputBytes: 32768, memoryBytes: 512 * 2 ** 20,
    stdoutBytes: 4096, timeoutMs: 15000 })
  const request = { expId: 'sample', inputs: [], script: `import os
from pathlib import Path
assert os.environ["CUDA_VISIBLE_DEVICES"] == ""
assert os.environ["NVIDIA_VISIBLE_DEVICES"] == "void"
assert not list(Path("/dev").glob("nvidia*"))
assert not Path("/dev/dri").exists()
for name in ["split.json", "rasters.npy", "labels.npy", "mask.npy", "windows.json"]:
    Path("/output", "eval-holdout-" + name).write_bytes(name.encode())
Path("/output/eval-train-rasters.npy").write_bytes(b"fit")
` }
  const args = { ...request, ...review.approveOnce(session, request) }
  for (const device of ['cuda', 'gpu', 'cuda:1', 'rocm', 'mps', driver.uuid]) {
    await assert.rejects(tool.execute({ ...args, device }, context), /BLOCKED_NO_HW_VRAM_ISOLATION/)
  }
  const receipt = await tool.execute({ ...args, device: 'cpu' }, context)
  assert.equal(receipt.receiptVersion, 'gis.receipt.v2')
  assert.equal(receipt.success, true)
  const { files } = JSON.parse(readFileSync(join(root, 'runs/sample/manifest.json')))
  for (const name of ['split.json', 'rasters.npy', 'labels.npy', 'mask.npy', 'windows.json']) {
    const path = 'runs/sample/holdout/' + name
    assert.equal(readFileSync(join(root, path), 'utf8'), name)
    assert.equal(files.find(file => file.path === path).sha256, sha(name))
  }
  assert.equal(readFileSync(join(root, 'runs/sample/eval/train-rasters.npy'), 'utf8'), 'fit')
})

test('the legacy pinned GPU entries remain valid without driver options', () => {
  for (const config of [{ ...gpu, trainerSha256: reviewedGpu.linear_binary },
    { ...gpu, trainerSha256: reviewedGpu.yolo_detect, detection: {
      size: 128, epochs: 1, confidence: .1, trainSha256: digest, valSha256: sha('val'), pretrained: false,
    } }]) assert.deepEqual(trainerConfig.parse(config), config)
})

test('explicit linear_binary is deterministic and publishes verified JSON with no GPU lease', async t => {
  const root = mkdtempSync(join(tmpdir(), 'gis-linear-'))
  const prior = process.env.GIS_RESOURCE_BROKER_DB
  process.env.GIS_RESOURCE_BROKER_DB = join(root, 'broker.db')
  t.after(() => {
    if (prior === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
    else process.env.GIS_RESOURCE_BROKER_DB = prior
    rmSync(root, { recursive: true, force: true })
  })
  const { trainerSha256 } = driverRegistry.linear_binary
  const trainer = approvedTrainer({ root, trainerSha256, timeoutMs: 15000 })
  const input = '[[1,2,3,4,1],[-1,-2,-3,-4,0]]'
  const config = { status: 'APPROVED_CPU_TRAINER', trainerSha256, cgroupRamBytes: 512 * 2 ** 20,
    driver: { id: 'linear_binary', trainSha256: sha(input), epochs: 20 } }
  for (const patch of [{ script: 'pass' }, { gpuDeviceUuid: driver.uuid }, { driver: { ...config.driver, epochs: 0 } }]) {
    assert.equal(trainerConfig.safeParse({ ...config, ...patch }).success, false)
  }
  const hashes = []
  for (const task of [randomUUID(), randomUUID()]) {
    const directory = join(root, task)
    mkdirSync(directory, { mode: 0o700 })
    writeFileSync(join(directory, 'train.json'), input)
    await trainer.run(config, task, AbortSignal.timeout(20000))
    const bytes = name => readFileSync(join(directory, 'published', name))
    const receipt = JSON.parse(bytes('receipt.json'))
    const hash = sha(bytes('manifest.json'))
    assert.equal(receipt.verifiedFacts[0].readbackHash, hash)
    for (const file of JSON.parse(bytes('manifest.json')).files) assert.equal(file.sha256, sha(bytes(file.path)))
    assert.ok(JSON.parse(bytes('model.json')).weight.every(w => w > 0 && Number.isFinite(w)))
    hashes.push(hash)
  }
  assert.equal(hashes[0], hashes[1])
  const db = new DatabaseSync(process.env.GIS_RESOURCE_BROKER_DB, { readOnly: true })
  const rows = db.prepare('SELECT * FROM resource_leases').all()
  db.close()
  assert.equal(rows.length, 2)
  assert.ok(rows.every(row => row.state === 'settled' && !row.gpu_device_uuid))
})
