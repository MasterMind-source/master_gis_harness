/** Cross-process admission, failure retention and worker-visible resource grants. */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import {
  estimateResources, ResourceBroker, resourceBrokerPath, runStaged, SandboxError, superviseGpu, withSandbox, withWorkspace,
  withWorkflowSandbox,
} from '../src/index.ts'

const host = {
  cpu: { logicalCores: 16, availableCores: 6, physicalCores: 4 },
  ram: { totalMiB: 16384, availableMiB: 4096 },
}

function setup(t, probe, sample = () => host) {
  const dir = mkdtempSync(join(import.meta.dirname, '.broker-'))
  const path = join(dir, 'leases.sqlite')
  const broker = new ResourceBroker(path, sample, probe)
  t.after(() => {
    broker.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, broker, path }
}

function reserve(broker, grant) {
  const result = broker.reserve(grant)
  assert.equal(result.ok, true)
  return [result.leaseId, result.leaseGeneration]
}

test('all workload estimates respect physical, available and cache bounds', () => {
  for (const workload of ['geoai_train', 'geoai_eval', 'raster_heavy', 'vector_heavy',
    'pointcloud_3d', 'photogrammetry', 'qgis_render', 'standard']) {
    const grant = estimateResources(host, workload)
    assert.ok(grant.cpuThreads >= 1 && grant.cpuThreads <= 4)
    assert.ok(grant.ramMiB >= grant.gdalCacheMiB && grant.ramMiB <= 4096)
    assert.deepEqual(estimateResources(host, workload, { cpuThreads: 90, ramMiB: 5000, gdalCacheMiB: 9000 }),
      { workload, cpuThreads: 4, ramMiB: 4096, gdalCacheMiB: 512 })
  }
  assert.throws(() => estimateResources(host, 'standard', { cpuThreads: -1 }), RangeError)
})

test('reserve, start, metrics and settlement reject stale generations and wrong phases across connections', t => {
  const { broker, path } = setup(t)
  const peer = new ResourceBroker(path, () => host)
  t.after(() => peer.close())
  const grant = broker.estimate('vector_heavy', { cpuThreads: 3, ramMiB: 2048 })
  const key = reserve(broker, grant)
  const stale = [key[0], key[1] + 1]
  const denied = { code: 'STALE_LEASE' }
  assert.throws(() => peer.heartbeat(...key), denied)
  assert.throws(() => peer.start(...stale, 'wrong'), denied)
  assert.deepEqual(peer.reserve(grant), { ok: false, code: 'RESOURCE_BUSY',
    requested: { cpuThreads: 3, ramMiB: 2048 }, available: { cpuThreads: 1, ramMiB: 2048 } })
  peer.start(...key, 'run')
  assert.throws(() => broker.start(...key, 'again'), denied)
  assert.throws(() => broker.heartbeat(...stale, { rssMiB: 900 }), denied)
  assert.throws(() => broker.quarantine(...stale, 'lost'), denied)
  assert.throws(() => broker.settle(...stale, 'done'), denied)
  assert.equal(broker.reserve(broker.estimate('standard', { ramMiB: 2049 })).code, 'RESOURCE_BUSY')
  broker.heartbeat(...key, { rssMiB: 800 })
  broker.heartbeat(...key)
  const [active] = peer.getBrokerSnapshot(0).leases
  assert.equal(active.runId, 'run')
  assert.equal(active.ownerPid, process.pid)
  assert.equal(active.health, 'stale')
  assert.deepEqual(active.observed, { rssMiB: 800 })
  assert.equal(peer.reserve(grant).ok, false)
  broker.settle(...key, 'done')
  assert.throws(() => broker.heartbeat(...key), denied)
  const second = reserve(peer, grant)
  assert.ok(second[1] > key[1])
  peer.settle(...second, 'cancelled')
  assert.deepEqual(broker.getBrokerSnapshot().leases, [])
})

test('admission deducts each outstanding grant once and returns only confirmed capacity', t => {
  let availableMiB = 7800
  const { broker } = setup(t, undefined, () => ({ ...host, ram: { ...host.ram, availableMiB } }))
  const grant = broker.estimate('standard', { ramMiB: 2048 })
  const held = reserve(broker, grant)
  broker.quarantine(...held, 'OUTCOME_UNKNOWN')
  const running = reserve(broker, grant)
  broker.start(...running, 'active')
  const pending = reserve(broker, grant)
  availableMiB = 7660
  const denial = broker.reserve(grant)
  assert.equal(denial.code, 'RESOURCE_BUSY')
  assert.equal(denial.available.ramMiB, 1516)
  assert.deepEqual(denial.available, broker.getBrokerSnapshot().available)
  broker.settle(...running, 'completed')
  broker.settle(...pending, 'cancelled')
  const next = reserve(broker, grant)
  assert.equal(broker.getBrokerSnapshot().available.ramMiB, 3564)
  broker.settle(...next, 'completed')
  assert.equal(broker.getBrokerSnapshot().available.ramMiB, 5612)
})

test('a quarantined reservation blocks RAM even while threads remain free', t => {
  const { broker } = setup(t)
  const key = reserve(broker, broker.estimate('qgis_render', { cpuThreads: 1, ramMiB: 4096 }))
  broker.quarantine(...key, 'OWNER_LOST')
  const result = broker.reserve(broker.estimate('standard'))
  assert.equal(result.code, 'RESOURCE_BUSY')
  assert.deepEqual(result.available, { cpuThreads: 3, ramMiB: 0 })
  assert.throws(() => broker.reconcile(...key, () => ({ verified: true, evidence: {} })),
    { code: 'RECONCILIATION_REQUIRED' })
  assert.equal(broker.getBrokerSnapshot().available.ramMiB, 0)
})

test('GPU intent, baseline and quarantine survive reopen and require positive verification', t => {
  let pids = []
  const probe = uuid => ({ uuid, usedVramMiB: 100, totalVramMiB: 800, computePids: pids, probedAt: new Date().toISOString() })
  const { broker, path } = setup(t, probe)
  const uuid = 'gpu-test'
  const missing = { runnableInSandbox: false }
  const profile = { ...host, backends: {
    cpu: { runnableInSandbox: true }, rocm: missing, mps: missing,
    cuda: { runnableInSandbox: true, devices: [{ uuid, totalVramMiB: 800, freeVramMiB: 700 }],
      runnableDevices: [{ uuid, isolationTier: 'shared_soft' }] },
  } }
  const grant = estimateResources(profile, 'geoai_train', { gpu: 'reviewed-gpu', minVramMiB: 600, cpuThreads: 4 })
  const key = reserve(broker, grant)
  broker.start(...key, 'training')
  assert.throws(() => broker.settle(...key, 'timeout'), { code: 'RECONCILIATION_REQUIRED' })
  assert.equal(broker.getBrokerSnapshot(0).leases[0].health, 'stale')
  pids = [991]
  broker.quarantine(...key, 'MONITOR_LOST', { phase: 'training' })
  const peer = new ResourceBroker(path, () => host, probe)
  t.after(() => peer.close())
  for (const op of [() => peer.heartbeat(...key), () => peer.start(...key, 'other'),
    () => peer.settle(...key, 'done'), () => peer.quarantine(...key, 'retry')]) assert.throws(op, { code: 'STALE_LEASE' })
  assert.throws(() => peer.reconcile(...key, () => undefined), { code: 'RECONCILIATION_REQUIRED' })
  assert.throws(() => peer.reconcile(key[0], key[1] + 1, assert.fail), { code: 'STALE_LEASE' })
  const [held] = peer.getBrokerSnapshot(0).leases
  assert.equal(held.health, 'quarantined')
  assert.equal(held.quarantineReason, 'MONITOR_LOST')
  assert.deepEqual(held.quarantineDetails, { phase: 'training' })
  assert.equal(held.reconcileState, 'pending')
  assert.equal(held.gpuDeviceUuid, uuid)
  assert.equal(held.gpuBackend, 'cuda')
  assert.equal(held.gpuBaselineVramMiB, 100)
  assert.equal(held.gpuReservedVramMiB, 600)
  assert.equal(peer.reserve(peer.estimate('standard')).code, 'RESOURCE_BUSY')
  assert.throws(() => peer.reconcile(...key, () => ({ verified: true, evidence: { checked: true } })),
    { code: 'RECONCILIATION_REQUIRED' })
  pids = []
  peer.reconcile(...key)
  assert.deepEqual(broker.getBrokerSnapshot().leases, [])
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const row = db.prepare('SELECT * FROM resource_leases').get()
    assert.equal(row.reconcile_state, 'verified')
    assert.deepEqual(JSON.parse(row.reconcile_evidence_json).telemetry.computePids, [])
    assert.deepEqual(JSON.parse(row.quarantine_details_json), { phase: 'training' })
  } finally { db.close() }
})

test('simultaneous WAL writers cannot overbook and vanished owners still consume capacity', { timeout: 15000 }, async t => {
  const { path, broker } = setup(t)
  const source = new URL('../src/resource-broker.ts', import.meta.url)
  const program = `
    import { ResourceBroker } from '${source}'
    const broker = new ResourceBroker(process.argv[1], () => (${JSON.stringify(host)}))
    const grant = broker.estimate('pointcloud_3d')
    process.send('ready')
    process.once('message', () => {
      const result = broker.reserve(grant)
      if (result.ok) broker.start(result.leaseId, result.leaseGeneration, String(process.pid))
      broker.close()
      process.send(result)
      process.disconnect()
    })
  `
  const writers = Array.from({ length: 5 }, () => {
    const child = spawn(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', program, path],
      { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
    const closed = once(child, 'close')
    t.after(async () => {
      if (child.exitCode === null) child.kill()
      await closed
    })
    return { child, ready: once(child, 'message'), closed }
  })
  await Promise.all(writers.map(writer => writer.ready))
  const results = await Promise.all(writers.map(async ({ child, closed }) => {
    const received = once(child, 'message')
    child.send('reserve')
    const [result] = await received
    assert.equal((await closed)[0], 0)
    return result
  }))
  assert.equal(results.filter(result => result.ok).length, 2)
  assert.equal(results.filter(result => result.code === 'RESOURCE_BUSY').length, 3)
  const { leases, available } = broker.getBrokerSnapshot(0)
  assert.deepEqual(available, { cpuThreads: 0, ramMiB: 0 })
  assert.equal(new Set(leases.map(lease => lease.leaseGeneration)).size, 2)
  assert.ok(leases.every(lease => lease.health === 'orphaned'))
  assert.equal(broker.reserve(broker.estimate('standard')).ok, false)
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
  } finally { db.close() }
})

const keys = ['OMP_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'MKL_NUM_THREADS', 'NUMEXPR_NUM_THREADS',
  'GDAL_NUM_THREADS', 'RAYON_NUM_THREADS', 'GDAL_CACHEMAX']
const expected = (threads, cache) => [...Array(6).fill(String(threads)), String(cache)]

function workerSpec(t) {
  const { broker, dir, path } = setup(t)
  const root = join(dir, 'workspace')
  mkdirSync(root)
  writeFileSync(join(root, 'source.txt'), 'data')
  const worker = join(dir, 'probe.py')
  writeFileSync(worker, `import os, json
assert 'GIS_RESOURCE_BROKER_DB' not in os.environ
print(json.dumps([os.environ[key] for key in ${JSON.stringify(keys)}]))
`)
  const governance = { broker, workload: 'raster_heavy', cpuThreads: 3, gdalCacheMiB: 42, runId: 'raster' }
  const spec = { root, worker, governance, inputs: [], inputBytes: 1024, outputBytes: 1048576, stdoutBytes: 1024 }
  return { broker, spec, path }
}

test('one-shot sandbox and both adapters pass only granted library limits to real GIS workers', async t => {
  const { broker, spec } = workerSpec(t)
  const signal = AbortSignal.timeout(15000)
  const check = text => assert.deepEqual(JSON.parse(text), expected(3, 42))
  await withSandbox(spec, signal, async job => {
    const [lease] = broker.getBrokerSnapshot().leases
    assert.equal(lease.runId, 'raster')
    assert.equal(lease.state, 'running')
    assert.equal(lease.workload, 'raster_heavy')
    await assert.rejects(withSandbox(spec, signal, assert.fail), { code: 'RESOURCE_BUSY' })
    check((await job.run({ cpuThreads: 999 })).stdout)
    check((await job.run({})).stdout)
  })
  check(await runStaged(spec, signal))
  await withWorkspace({ ...spec, fields: ['input'], target: 'output' },
    { root: spec.root, args: { input: 'source.txt', operation: 'inspect' } }, signal, check)
  assert.deepEqual(broker.getBrokerSnapshot().leases, [])
  assert.deepEqual(readdirSync(spec.root), ['source.txt'])
})

test('a lost lease vetoes publication and successful cleanup releases an ordinary rejected job', async t => {
  const { broker, spec } = workerSpec(t)
  const signal = AbortSignal.timeout(10000)
  await assert.rejects(withSandbox(spec, signal, async () => { throw new Error('rejected') }), /rejected/)
  assert.equal(broker.getBrokerSnapshot().leases.length, 0)
  spec.destination = { path: 'published', directory: false, files: ['result'] }
  await assert.rejects(withSandbox(spec, signal, async job => {
    await job.run({})
    await job.artifact('result', 'data')
    const [lease] = broker.getBrokerSnapshot().leases
    broker.quarantine(lease.leaseId, lease.leaseGeneration, 'EXTERNAL_HOLD')
  }), { code: 'OUTCOME_UNKNOWN' })
  assert.equal(existsSync(join(spec.root, 'published')), false)
  assert.equal(broker.getBrokerSnapshot().leases[0].quarantineReason, 'EXTERNAL_HOLD')
})

test('default private WAL is shared without an environment override and records the actual grant', async t => {
  const { spec } = workerSpec(t)
  const previous = { HOME: process.env.HOME, GIS_RESOURCE_BROKER_DB: process.env.GIS_RESOURCE_BROKER_DB }
  process.env.HOME = join(spec.root, 'private-home')
  delete process.env.GIS_RESOURCE_BROKER_DB
  t.after(() => {
    Object.assign(process.env, previous)
    if (previous.GIS_RESOURCE_BROKER_DB === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
  })
  delete spec.governance
  const signal = AbortSignal.timeout(10000)
  spec.memoryBytes = 128 * 2 ** 20
  await withSandbox(spec, signal, async job => {
    const path = resourceBrokerPath()
    assert.deepEqual(JSON.parse((await job.run({})).stdout), expected(1, 16))
    assert.equal(path, join(process.env.HOME, '.local/state/dsh-gis/resource-broker.sqlite'))
    assert.equal(statSync(join(path, '..')).mode & 0o777, 0o700)
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
      assert.equal(db.prepare("SELECT state FROM resource_leases").get().state, 'running')
    } finally { db.close() }
  })
  const peer = new ResourceBroker(resourceBrokerPath())
  try { assert.deepEqual(peer.getBrokerSnapshot().leases, []) } finally { peer.close() }
})

test('BWRAP enforces both address-space limits at the smaller of the worker and workflow budgets', {
  skip: process.platform !== 'linux' || process.env.GIS_SANDBOX_MODE === 'L1_OCI',
}, async t => {
  const { broker, spec } = workerSpec(t)
  writeFileSync(spec.worker, 'import json, resource\nprint(json.dumps(resource.getrlimit(resource.RLIMIT_AS)))\n')
  const signal = AbortSignal.timeout(15000)
  const budget = { maxWallClockSec: 15, maxCpuThreads: 1, maxRamMiB: 512, allowGpu: false }
  async function check(expectedMiB) {
    await withSandbox(spec, signal, async job => {
      assert.equal(broker.getBrokerSnapshot().leases[0].ramMiB, expectedMiB)
      const bytes = expectedMiB * 2 ** 20
      assert.deepEqual(JSON.parse((await job.run({})).stdout), [bytes, bytes])
    })
    assert.deepEqual(broker.getBrokerSnapshot().leases, [])
  }
  await check(2048)
  await withWorkflowSandbox({ budget, signal, runId: 'bounded' }, async () => {
    await check(512)
    spec.memoryBytes = 128 * 2 ** 20
    await check(128)
  })
})

test('a node deadline applies even when an adapter supplies its own independent signal', async t => {
  const { spec } = workerSpec(t)
  const signal = AbortSignal.timeout(10000)
  const budget = { maxWallClockSec: 0.1, maxCpuThreads: 1, maxRamMiB: 512, allowGpu: false }
  await withWorkflowSandbox({ budget, signal, runId: 'bounded' }, async () => {
    await assert.rejects(superviseGpu({}, signal, assert.fail), { code: 'BUDGET_GPU_DISALLOWED' })
    await assert.rejects(withSandbox({ ...spec, image: 'gis-oci-gpu' }, signal, assert.fail), { code: 'BUDGET_GPU_DISALLOWED' })
    await new Promise(resolve => setTimeout(resolve, 150))
    await assert.rejects(withSandbox(spec, signal, assert.fail), { name: 'TimeoutError' })
  })
})

test('an explicit ledger covers existing callers and retains uncertain cleanup', async t => {
  const { broker, spec, path } = workerSpec(t)
  delete spec.governance
  const previous = process.env.GIS_RESOURCE_BROKER_DB
  t.after(() => {
    if (previous === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
    else process.env.GIS_RESOURCE_BROKER_DB = previous
  })
  process.env.GIS_RESOURCE_BROKER_DB = path
  spec.memoryBytes = 128 * 2 ** 20
  const signal = AbortSignal.timeout(10000)
  await assert.rejects(superviseGpu({ cgroupRamBytes: spec.memoryBytes }, signal, assert.fail),
    { code: 'BLOCKED_NO_HW_VRAM_ISOLATION' })
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const trainer = db.prepare("SELECT * FROM resource_leases WHERE workload='geoai_train'").get()
    assert.equal(trainer.state, 'settled')
    assert.equal(trainer.outcome, 'failed')
    assert.equal(trainer.ram_mib, 128)
  } finally { db.close() }
  await assert.rejects(withSandbox(spec, signal, async job => {
    assert.equal(broker.getBrokerSnapshot().leases[0].ramMiB, 128)
    assert.deepEqual(JSON.parse((await job.run({})).stdout), expected(1, 16))
    throw new SandboxError('CLEANUP_FAILED')
  }), { code: 'CLEANUP_FAILED' })
  assert.equal(broker.getBrokerSnapshot().leases[0].quarantineReason, 'CLEANUP_FAILED')
})

test('OCI and reviewed trainer argv use fixed environment names and reject invalid limits', () => {
  const result = execFileSync('/usr/bin/python3', ['-IB', '-c', `
import json, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from runner import command, Refusal
from gpu import limits
cfg = dict(mode='L1_OCI', engine='docker', image='gis-oci-cpu', python='/usr/bin/python3',
           memoryBytes=256 << 20, cpuThreads=2, gdalCacheMiB=24)
def collect(argv):
    return dict(flag[6:].split('=', 1) for flag in argv if flag.startswith('--env='))
def create(**changes):
    return command(cfg | changes, Path('/private'), 'test', False, [], 'digest')
print(json.dumps([collect(create()), collect(limits(256 << 20))]))
for invalid in [dict(cpuThreads=True), dict(gdalCacheMiB=33), dict(cpuThreads='1 --privileged')]:
    try:
        create(**invalid)
    except Refusal:
        continue
    raise AssertionError
`, join(import.meta.dirname, '../host')])
  const [oci, gpu] = JSON.parse(result)
  assert.deepEqual(keys.map(key => oci[key]), expected(2, 24))
  assert.deepEqual(keys.map(key => gpu[key]), expected(1, 32))
})
