import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { driverRegistry } from '../src/trainer.ts'
import { boot } from '@deepseek-ai/dsh-app-boot'

function profileOf(backend, total = 0, { free = total, runnable = true, tier = 'exclusive_uuid', cpuReady = true } = {}) {
  const absent = { detected: false, runnableInSandbox: false, isolationTier: 'unavailable', devices: [], runnableDevices: [] }
  const uuid = (tier === 'hw_mig' ? 'MIG-' : 'GPU-') + '17f32f4c-1b41-402e-95e2-4701cf524033'
  const backends = { cuda: absent, rocm: absent, mps: absent, cpu: {
    ...absent, detected: true, runnableInSandbox: cpuReady, isolationTier: cpuReady ? 'cpu_only' : 'unavailable',
  } }
  if (backend !== 'cpu') backends[backend] = {
    detected: true, runnableInSandbox: runnable, isolationTier: runnable ? tier : 'unavailable',
    devices: [{ uuid, name: 'Synthetic device', backend, totalVramMiB: total, freeVramMiB: free,
      ...(backend === 'cuda' && { computeCapability: '8.9' }) }],
    runnableDevices: runnable ? [{ uuid, isolationTier: tier }] : [],
  }
  return { cpu: { logicalCores: 12, availableCores: 8, physicalCores: 6, arch: 'fixture', platform: 'fixture' },
    ram: { totalMiB: 32768, availableMiB: 16384 },
    sandbox: { mode: 'L1_OCI', bwrap: false, oci: true, gpuPassthrough: backend !== 'cpu' && runnable }, backends }
}

const matrix = [
  ['CUDA 6 GiB', profileOf('cuda', 6144), 'cuda', 'fp16', 1, 8, 512, 64, 1536],
  ['CUDA 8 GiB', profileOf('cuda', 8192), 'cuda', 'bf16', 2, 4, 512, 64, 2048],
  ['CUDA 12 GiB', profileOf('cuda', 12288), 'cuda', 'bf16', 4, 2, 768, 96, 3072],
  ['CUDA 16 GiB', profileOf('cuda', 16384), 'cuda', 'bf16', 4, 2, 768, 96, 4096],
  ['CUDA 24 GiB', profileOf('cuda', 24576), 'cuda', 'bf16', 8, 1, 1024, 128, 6144],
  ['CUDA 24 GiB with low free VRAM', profileOf('cuda', 24576, { free: 3400 }), 'cuda', 'fp16', 1, 8, 512, 64, 850],
  ['ROCm', profileOf('rocm', 24576), 'rocm', 'fp32', 4, 2, 768, 96, 6144],
  ['Apple MPS', profileOf('mps', 24576, { tier: 'shared_soft' }), 'mps', 'fp32', 2, 4, 512, 64, 6554],
  ['CPU only', profileOf('cpu'), 'cpu', 'fp32', 1, 1, 512, 64, 0],
  ['CUDA detected without sandbox passthrough', profileOf('cuda', 24576, { runnable: false }), 'cpu', 'fp32', 1, 1, 512, 64, 0],
  ['Verified MIG', profileOf('cuda', 8192, { tier: 'hw_mig' }), 'cuda', 'bf16', 2, 4, 512, 64, 1229],
]

test('GeoAI tools compose through the Loader', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'geoai-planning-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const live = profileOf('cuda', 8192)
  const advisor = join(temp, 'advisor.mjs')
  await writeFile(advisor, `export function apply(ctx) {
    let samples = 0
    ctx.provide('gisHardwareAdvisor', {
      get samples() { return samples },
      async probe(signal) { signal.throwIfAborted(); ++samples; return ${JSON.stringify(live)} }
    })
  }\n`)
  const config = join(temp, 'cordis.yml')
  const plugins = ['session', 'session-projection', 'system-prompt', 'tools', 'tool-executor-native']
    .map(id => ({ id, name: '@deepseek-ai/dsh-' + id }))
  const modules = ['vision-guide', 'tabular-ml'].map(id =>
    ({ id, name: new URL(`../src/${id}.ts`, import.meta.url).href, required: true }))
  await writeFile(config, JSON.stringify([...plugins, { id: 'advisor', name: advisor }, ...modules]))
  const ctx = await boot('geoai-planning-test', config, undefined, undefined, new URL('../', import.meta.url).href)
  const tools = ctx.tools
  t.after(async () => { await ctx.fiber.dispose(); assert.deepEqual(tools.schemas(), []) })
  assert.deepEqual(tools.schemas().map(row => row.name).sort(),
    ['geoai.plan_hardware', 'geoai.scaffold_tabular', 'geoai.scaffold_vision'])
  const session = ctx.sessions.create('planning-fixture', { meta: { cwd: temp } })
  const agent = { id: session.id, ctx, session }
  async function invoke(name, args) {
    const { results } = await tools.execute({ agent, signal: AbortSignal.timeout(5000), calls: [
      { id: crypto.randomUUID(), type: 'tool-call', name: 'geoai.' + name, arguments: JSON.stringify(args) },
    ] })
    return results[0].result
  }
  async function plan(name, args) {
    const result = await invoke(name, args)
    assert.equal(result.isError, false, JSON.stringify(result.content))
    return result.value.plan
  }
  for (const [name, profile, backend, precision, batchSize, grad, tile, overlap, margin] of matrix) {
    await t.test(name, async () => {
      const value = await plan('plan_hardware', { workload: 'reviewed-gpu', profile })
      assert.equal(value.profileSource, 'offline')
      assert.equal(value.placement.recommendedBackend, backend)
      const config = value.gpu ?? value.cpu
      assert.equal(config.backend, backend)
      assert.deepEqual([config.precision, config.batchSize, config.gradientAccumulation, config.tileSize,
        config.tileOverlap, config.vramMarginMiB], [precision, batchSize, grad, tile, overlap, margin])
      assert.ok(config.inferenceBatchSize >= 1)
      assert.ok(config.dataloaderWorkers + config.threadBudgets.OMP_NUM_THREADS <= profile.cpu.physicalCores)
      assert.ok(Object.values(config.threadBudgets).every(value => value > 0 && value <= 4))
      assert.equal(value.executionAuthorized, false)
      assert.equal(value.policy.genericOciGpuProbe, profile.sandbox.gpuPassthrough ? 'verified' : 'unverified')
      assert.equal(value.policy.approvedDirectUuidTrainer, profile.backends.cuda.devices.some(row => row.uuid.startsWith('GPU-'))
        ? 'requires_host_verification' : 'no_available_cuda_uuid')
      assert.equal(value.policy.selectedArbitraryGpuScript,
        name === 'Verified MIG' ? 'REQUIRES_VERIFIED_MIG_AND_APPROVAL' : 'DISALLOWED')
      assert.equal(value.policy.gpuExecution, 'AUDITED_PARAMETERIZED_DRIVER_REQUIRED')
      assert.equal(value.policy.cpuExecution, 'SANDBOX_PER_CALL_APPROVAL_REQUIRED')
      if (value.gpu) {
        assert.equal(config.vramBudgetMiB + margin, config.freeVramMiB)
        assert.equal(value.placement.gpuDeviceUuid, profile.backends[backend].devices[0].uuid)
      }
      if (name.includes('without sandbox')) {
        assert.equal(value.backends.cuda.detected, true)
        assert.equal(value.backends.cuda.runnableInSandbox, false)
        assert.equal(value.backends.cuda.isolationTier, 'unavailable')
        assert.equal(value.policy.genericOciGpuProbe, 'unverified')
        assert.equal(value.policy.approvedDirectUuidTrainer, 'requires_host_verification')
      }
    })
  }
  await t.test('live observations, minimum free VRAM and CPU-only requests', async () => {
    assert.equal(ctx.gisHardwareAdvisor.samples, 0)
    const result = await plan('plan_hardware', { workload: 'reviewed-gpu', minVramMiB: 4096 })
    assert.equal(result.profileSource, 'live')
    assert.equal(result.gpu.backend, 'cuda')
    assert.equal((await plan('plan_hardware', { workload: 'reviewed-gpu', minVramMiB: 8193 })).gpu, null)
    assert.equal((await plan('plan_hardware', { workload: 'cpu' })).gpu, null)
    assert.equal(ctx.gisHardwareAdvisor.samples, 3)
    const low = profileOf('cpu')
    low.cpu.availableCores = 2
    low.ram.availableMiB = 800
    const bounded = await plan('plan_hardware', { workload: 'cpu', profile: low })
    assert.equal(bounded.cpu.tileSize, 256)
    assert.deepEqual(bounded.cpu.threadBudgets, { OMP_NUM_THREADS: 1, OPENBLAS_NUM_THREADS: 1, GDAL_NUM_THREADS: 1 })
  })
  await t.test('direct UUID diagnostics use host inventory and exclude occupied devices', async () => {
    const profile = profileOf('cuda', 8192, { runnable: false })
    profile.sandbox.mode = 'L1_BWRAP'
    const request = { workload: 'reviewed-gpu', profile }
    const observed = await plan('plan_hardware', request)
    assert.equal(observed.policy.genericOciGpuProbe, 'not_selected')
    assert.equal(observed.policy.approvedDirectUuidTrainer, 'requires_host_verification')
    const [device] = profile.backends.cuda.devices
    profile.gpuLeases = { busyGpuUuids: [], quarantinedGpuUuids: [device.uuid], exclusiveReadyGpuUuids: [] }
    const blocked = await plan('plan_hardware', request)
    assert.equal(blocked.policy.approvedDirectUuidTrainer, 'no_available_cuda_uuid')
    assert.equal(blocked.executionAuthorized, false)
    profile.gpuLeases.quarantinedGpuUuids = []
    device.migEnabled = true
    assert.equal((await plan('plan_hardware', request)).policy.approvedDirectUuidTrainer, 'no_available_cuda_uuid')
  })
  await t.test('occupied GPUs, unmeasured memory and sandbox unavailability fail closed', async () => {
    const busy = profileOf('cuda', 8192, { tier: 'hw_mig' })
    busy.gpuLeases = { quarantinedGpuUuids: [busy.backends.cuda.devices[0].uuid], busyGpuUuids: [], exclusiveReadyGpuUuids: [] }
    const small = profileOf('rocm', 8192, { free: 512 })
    const unavailable = profileOf('mps', 0, { cpuReady: false, tier: 'shared_soft' })
    for (const [profile, expected] of [[busy, 'cpu'], [small, 'cpu'], [unavailable, null]]) {
      const value = await plan('plan_hardware', { workload: 'reviewed-gpu', profile })
      assert.equal(value.placement.recommendedBackend, expected)
      assert.equal(value.gpu, null)
      assert.equal(value.policy.selectedArbitraryGpuScript, 'DISALLOWED')
      assert.equal(value.cpu.runnableInSandbox, expected === 'cpu')
    }
  })
  await t.test('a mixed-device backend only grants conditional MIG policy to its verified UUID', async () => {
    const profile = profileOf('cuda', 6144, { tier: 'hw_mig' })
    const full = live.backends.cuda
    profile.backends.cuda.devices.push(...full.devices)
    profile.backends.cuda.runnableDevices.push(...full.runnableDevices)
    const mig = await plan('plan_hardware', { workload: 'reviewed-gpu', profile })
    const shared = await plan('plan_hardware', { workload: 'reviewed-gpu', profile, minVramMiB: 7000 })
    assert.equal(mig.gpu.uuid, profile.backends.cuda.devices[0].uuid)
    assert.equal(shared.gpu.uuid, full.devices[0].uuid)
    assert.equal(shared.policy.selectedArbitraryGpuScript, 'DISALLOWED')
  })
  await t.test('scientific CPU experiment placement carries the reviewed runner settings', async () => {
    const value = await plan('plan_hardware', { workload: 'cpu', image: 'sci', memoryTierGiB: 2, stagingBytes: 64 * 2 ** 20, profile: live })
    assert.deepEqual(value.cpuExperiment, {
      tool: 'geoai.run_python', sandbox: { image: 'sci', memoryTierGiB: 2, stagingBytes: 64 * 2 ** 20 },
      runnableInSandbox: true, executionAuthorized: false,
      operator: { tool: 'gis_extension_run_operator', args: { capability_tag: 'geoai.lab' } },
    })
  })
  await t.test('invalid planning requests stop before probing', async () => {
    const before = ctx.gisHardwareAdvisor.samples
    const forged = structuredClone(live)
    forged.backends.cuda.runnableDevices[0].uuid = 'unmatched-uuid'
    const cases = {
      plan_hardware: [{ workload: 'cpu', minVramMiB: 1 }, { workload: 'reviewed-gpu', minVramMiB: -1 },
        { workload: 'reviewed-gpu', profile: forged }, { workload: 'arbitrary-gpu' }],
      scaffold_vision: [{ task: 'unknown' }, { task: 'change_detection', exportFormat: 'pt' },
        { task: 'object_detection', inputPath: 'assets/../secret.json' },
        { task: 'semantic_segmentation', inputPath: '/input/assets/vision.json' },
        { task: 'object_detection', inputPath: 'assets/vision.json\n' }, { task: 'change_detection', blockSize: 10, buffer: 10 },
        { task: 'continuous_regression' },
        ...[{ loss: 'custom' }, { exportFormat: 'json' }, { backbone: 'custom' }, { id: 'custom' }, { unit: 'm\n' }]
          .map(patch => ({ task: 'continuous_regression', unit: 'm', ...patch }))],
      scaffold_tabular: [
        ...[['yield'], ['slope', 'slope'], [], ['../slope'], ['x\nimport y']].map(features => ({ features })),
        { target: 'x" + code' }, { folds: 1 }, { exportFormat: 'pkl' },
        { inputPath: 'assets\\table.json' },
      ].map(args => ({ task: 'regression', target: 'yield', features: ['slope'], ...args })),
    }
    for (const [tool, args] of Object.entries(cases)) {
      for (const arg of args) assert.equal((await invoke(tool, arg)).isError, true, JSON.stringify(arg))
    }
    assert.equal(ctx.gisHardwareAdvisor.samples, before)
  })

  const generated = {}
  for (const [task, framework] of [['object_detection', 'ultralytics'], ['semantic_segmentation', 'torchvision'],
    ['change_detection', 'pytorch']]) {
    await t.test(`vision scaffold: ${task}`, async () => {
      const sandbox = { image: 'sci', memoryTierGiB: 2, stagingBytes: 64 * 2 ** 20 }
      const value = await plan('scaffold_vision', { task, profile: live, blockSize: 100, buffer: 10,
        exportFormat: 'safetensors', ...sandbox })
      assert.deepEqual(value.cpuPrep.sandbox, sandbox)
      const driver = value.gpuDriver
      assert.equal(driverRegistry[driver.id].task, task)
      assert.equal(driverRegistry[driver.id].backbone, driver.backbone)
      assert.equal(driver.framework, framework)
      assert.equal(driver.task, task)
      assert.equal(driver.exportFormat, 'safetensors')
      assert.equal(driver.precision, 'bf16')
      assert.equal(driver.tileManifest, 'eval/vision-fit.json')
      assert.equal(Object.hasOwn(driver, 'inputPath'), false)
      assert.equal(driver.tileSize, value.cpuPrep.tileSize)
      assert.ok(driver.vramBudgetMiB > 0)
      assert.equal(value.cpuFallback.precision, 'fp32')
      assert.equal(value.cpuPrep.exportFormat, 'json')
      assert.equal(value.executionAuthorized, false)
      generated[task] = value.cpuPrep.script
    })
  }
  await t.test('continuous regression plans CPU preparation and conservative ONNX driver settings', async () => {
    const task = 'continuous_regression'
    const { gpuDriver, cpuPrep, ...value } = await plan('scaffold_vision', { task, unit: '°C', profile: live })
    assert.deepEqual(value.metrics, ['RMSE', 'Bias', 'ubRMSE', 'Pearson R'])
    assert.equal(value.executionAuthorized, false)
    assert.equal(value.policy.selectedArbitraryGpuScript, 'DISALLOWED')
    assert.deepEqual(gpuDriver, {
      execution: 'AUDITED_PARAMETERIZED_DRIVER_REQUIRED', id: 'pytorch_pixel_regression',
      task, framework: 'pytorch', backbone: 'small_fcn_v1', backend: 'cuda', uuid: live.backends.cuda.devices[0].uuid,
      vramBudgetMiB: 6144, seed: 42, tileSize: 256, batchSize: 1, gradAccumSteps: 4, amp: true, precision: 'fp16',
      loss: 'huber', unit: '°C', exportFormat: 'onnx', tileManifest: 'eval/vision-fit.json',
    })
    assert.equal(cpuPrep.tileSize, 256)
    assert.equal(cpuPrep.unit, '°C')
    assert.deepEqual(cpuPrep.sandbox, { image: 'sci' })
    assert.equal(cpuPrep.outputs.filter(name => name.startsWith('eval-holdout-')).length, 5)
    const cpuOnly = await plan('scaffold_vision', { task, unit: 'm', loss: 'l1', profile: profileOf('cpu') })
    assert.equal(cpuOnly.gpuDriver, null)
    assert.equal(cpuOnly.cpuPrep.tileSize, 256)
    assert.equal((await plan('scaffold_vision', { task, unit: 'm', loss: 'mse', profile: live })).gpuDriver.loss, 'mse')
    generated[task] = cpuPrep.script
  })
  await t.test('vision CPU fallback and legacy task spelling', async () => {
    const value = await plan('scaffold_vision', { task: 'change-detection',
      profile: profileOf('mps', 8192, { runnable: false }), exportFormat: 'json' })
    assert.equal(value.task, 'change-detection')
    assert.equal(value.gpuDriver, null)
    assert.equal(value.cpuPrep.task, 'change_detection')
    assert.equal(value.cpuFallback.runnableInSandbox, true)
    assert.equal(value.cpuPrep.tileSize, value.cpuFallback.tileSize)
    assert.equal((await plan('scaffold_vision', { task: 'object-detection' })).gpuDriver.exportFormat, 'onnx')
  })
  for (const task of ['classification', 'regression']) {
    for (const estimator of ['baseline', 'scikit-learn']) {
      await t.test(`tabular scaffold: ${task} using ${estimator}`, async () => {
        const value = await plan('scaffold_tabular', {
          task, estimator, target: 'response', features: ['signal', 'scale'], folds: 3, blockSize: 100, buffer: 10,
        })
        assert.equal(value.profileSource, 'live')
        assert.equal(value.backend, 'cpu')
        assert.equal(value.sandbox.image, estimator === 'scikit-learn' ? 'sci' : 'gis-oci-cpu')
        assert.deepEqual(value.operator, { tool: 'gis_extension_run_operator', args: { capability_tag: 'geoai.tabular_ml' } })
        assert.equal(value.runnableInSandbox, true)
        assert.equal(value.threadBudgets.OMP_NUM_THREADS, 4)
        assert.equal(value.folds, 3)
        assert.equal(value.exportFormat, 'json')
        assert.equal(value.executionAuthorized, false)
        generated[`${task}-${estimator}`] = value.script
      })
    }
  }
  await t.test('all generated Python scripts parse and exclude executable model serialization', async () => {
    assert.equal(Object.keys(generated).length, 8)
    for (const script of Object.values(generated)) assert.doesNotMatch(script, /pickle|joblib|torch\.load/i)
    const parsed = spawnSync('python3', ['-B', '-c',
      'import ast, json, sys\nfor script in json.load(sys.stdin).values():\n    ast.parse(script)'],
    { input: JSON.stringify(generated), encoding: 'utf8', timeout: 5000 })
    assert.equal(parsed.status, 0, parsed.stderr || String(parsed.error))
    const destination = process.env.GEOAI_GENERATED_TEMPLATES
    if (destination) {
      for (const [name, script] of Object.entries(generated)) await writeFile(join(destination, name + '.py'), script, { flag: 'wx' })
    }
  })
})

test('tabular scaffolding can use conservative CPU defaults without a hardware advisor', async t => {
  const root = await mkdtemp(join(tmpdir(), 'geoai-tabular-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const config = join(root, 'cordis.yml')
  await writeFile(config, JSON.stringify([
    ...['session', 'session-projection', 'system-prompt', 'tools', 'tool-executor-native'].map(id =>
      ({ id, name: '@deepseek-ai/dsh-' + id })),
    { id: 'tabular', name: new URL('../src/tabular-ml.ts', import.meta.url).href, required: true },
  ]))
  const ctx = await boot('geoai-tabular-test', config, undefined, undefined, new URL('../', import.meta.url).href)
  t.after(() => ctx.fiber.dispose())
  const session = ctx.sessions.create('tabular-fixture', { meta: { cwd: root } })
  let sequence = 0
  const base = { task: 'classification', target: 'label', features: ['feature'] }
  async function run(args) {
    const { results: [entry] } = await ctx.tools.execute({
      agent: { id: session.id, ctx, session }, signal: AbortSignal.timeout(5000),
      calls: [{ id: 'offline-tabular-' + ++sequence, type: 'tool-call', name: 'geoai.scaffold_tabular',
        arguments: JSON.stringify({ ...base, ...args }) }],
    })
    return entry.result
  }
  const result = await run({})
  assert.equal(result.isError, false, JSON.stringify(result.content))
  assert.equal(result.value.plan.profileSource, 'default')
  assert.equal(result.value.plan.runnableInSandbox, null)
  assert.equal(result.value.plan.threadBudgets.OMP_NUM_THREADS, 1)
  const path = 'assets/observations.parquet'
  const bytes = Buffer.from('pinned plan input')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  await mkdir(join(root, 'assets'))
  await writeFile(join(root, path), bytes)
  const value = { artifact_kind: 'geoparquet', row_count: 10 }
  const inputPath = { format: 'geoparquet', value, files: [{ path, sha256 }] }
  const decoded = await run({ inputPath, memoryTierGiB: 1, stagingBytes: 64 * 2 ** 20 })
  assert.equal(decoded.isError, false, JSON.stringify(decoded.content))
  const plan = decoded.value.plan
  assert.deepEqual(plan.decodedSources, [{ path, sha256, format: 'geoparquet', artifact_kind: 'geoparquet', metadata: value }])
  assert.deepEqual(plan.sandbox, { image: 'sci', memoryTierGiB: 1, stagingBytes: 64 * 2 ** 20 })
  assert.match(plan.script, new RegExp(sha256))
  for (const args of [
    { inputPath: { ...inputPath, value: { artifact_kind: 'geotiff' } } },
    { inputPath: { ...inputPath, files: [{ path, sha256: '0'.repeat(64) }] } },
    { inputPath, memoryTierGiB: 3 },
  ]) assert.equal((await run(args)).isError, true)
})
