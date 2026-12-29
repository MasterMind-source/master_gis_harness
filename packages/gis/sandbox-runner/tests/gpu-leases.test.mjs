/** UUID admission and durable post-exit evidence across independent owners. */
import assert from 'node:assert/strict'
import childProcess, { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { probeGpuDeviceTelemetry, ResourceBroker, superviseGpu, resourceBrokerPath, withWorkflowSandbox } from '../src/index.ts'
import { nvidiaDeviceUuids } from '../src/gpu-telemetry.ts'
import { readGpuLeases } from '../hardware/index.mjs'

const first = 'GPU-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const second = 'GPU-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
const host = {
  cpu: { logicalCores: 4, availableCores: 4 }, ram: { totalMiB: 8192, availableMiB: 4096 },
  backends: { cuda: { runnableDevices: [{ uuid: first }, { uuid: second }] } },
}

function setup(t) {
  const dir = mkdtempSync(join(import.meta.dirname, '.gpu-leases-'))
  const path = join(dir, 'leases.sqlite')
  const sample = { usedVramMiB: 101, totalVramMiB: 1024, computePids: [] }
  const probe = uuid => {
    if (sample.timeout) throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })
    return { uuid, probedAt: new Date().toISOString(), ...sample }
  }
  const broker = new ResourceBroker(path, () => host, probe)
  const peer = new ResourceBroker(path, () => host, probe)
  const db = new DatabaseSync(path)
  const grant = deviceUuid => ({ ...broker.estimate('standard', { ramMiB: 2048 }),
    gpu: { deviceUuid, backend: 'cuda', baselineVramMiB: 900, reservedVramMiB: 100 } })
  const reserve = uuid => {
    const result = broker.reserve(grant(uuid))
    assert.equal(result.ok, true)
    assert.equal(result.gpuBaselineVramMiB, sample.usedVramMiB)
    return [result.leaseId, result.leaseGeneration]
  }
  const row = key => db.prepare('SELECT * FROM resource_leases WHERE lease_id=?').get(key[0])
  t.after(() => {
    db.close()
    peer.close()
    broker.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { broker, peer, path, db, grant, reserve, row, sample }
}

test('UUID exclusion precedes capacity checks and survives stale heartbeats, owner loss and quarantine', async t => {
  const { broker, peer, path, db, grant, reserve } = setup(t)
  const prior = process.env.GIS_RESOURCE_BROKER_DB
  process.env.GIS_RESOURCE_BROKER_DB = path
  t.after(() => {
    if (prior === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
    else process.env.GIS_RESOURCE_BROKER_DB = prior
  })
  const a = reserve(first)
  assert.equal(peer.reserve(grant(first)).code, 'GPU_BUSY')
  assert.deepEqual(peer.getBrokerSnapshot().gpuLeases.exclusiveReadyGpuUuids, [second])
  const owner = childProcess.spawn(process.execPath, ['-e', 'process.stdin.resume()'])
  const closed = once(owner, 'close')
  try { broker.start(...a, 'first', owner.pid) } finally { owner.stdin.end() }
  await closed
  const b = reserve(second)
  db.exec('UPDATE resource_leases SET reserved_at=1, heartbeat_at=1')
  assert.equal(peer.getBrokerSnapshot().available.ramMiB, 0)
  const busy = peer.reserve(grant(first))
  assert.equal(busy.code, 'GPU_BUSY')
  assert.equal(busy.lease.leaseId, a[0])
  assert.equal(busy.lease.state, 'running')
  assert.equal(peer.reserve(grant(second)).lease.state, 'reserved')
  assert.equal(peer.reserve(grant('other')).code, 'RESOURCE_BUSY')
  broker.quarantine(...a, 'ORPHANED')
  const refusal = peer.reserve(grant(first))
  assert.equal(refusal.code, 'GPU_QUARANTINED')
  assert.equal(refusal.lease.quarantineReason, 'ORPHANED')
  assert.deepEqual(peer.getBrokerSnapshot(0).gpuLeases.quarantinedGpuUuids, [first])
  assert.deepEqual(readGpuLeases().quarantinedGpuUuids, [first])
  await assert.rejects(superviseGpu({ gpuDeviceUuid: first, nvmlLimitBytes: 100, cgroupRamBytes: 4096 },
    new AbortController().signal, assert.fail), { code: 'GPU_QUARANTINED' })
  peer.settle(...b, 'cancelled')
  assert.equal(broker.getBrokerSnapshot(0).available.ramMiB, 2048)
  assert.throws(() => peer.settle(...a, 'timeout'), { code: 'STALE_LEASE' })
  assert.equal(peer.reserve(grant(first)).code, 'GPU_QUARANTINED')
  peer.reconcile(...a)
  assert.deepEqual(peer.getBrokerSnapshot().gpuLeases.exclusiveReadyGpuUuids, [first, second])
})

test('live baseline replaces the placement estimate and exactly 16 MiB of residual VRAM is accepted', t => {
  const { broker, reserve, row, sample } = setup(t)
  const key = reserve(first)
  broker.start(...key, 'trainer')
  assert.equal(row(key).gpu_baseline_vram_mib, 101)
  sample.usedVramMiB += 16
  assert.equal(broker.settle(...key, 'completed'), 'settled')
  const saved = row(key)
  assert.equal(saved.state, 'settled')
  const evidence = JSON.parse(saved.reconcile_evidence_json)
  assert.equal(evidence.verified, true)
  assert.equal(evidence.telemetry.uuid, first)
  assert.equal(evidence.telemetry.usedVramMiB, 117)
  assert.deepEqual(evidence.telemetry.computePids, [])
  assert.deepEqual(broker.getBrokerSnapshot().available, broker.getBrokerSnapshot().total)
})

for (const [name, change, reason] of [
  ['leftover PID', { computePids: [42] }, 'GPU_COMPUTE_PIDS'],
  ['17 MiB increase', { usedVramMiB: 118 }, 'GPU_VRAM_REMAINS'],
  ['probe timeout', { timeout: true }, 'GPU_TELEMETRY_FAILED'],
  ['wrong device', { uuid: second }, 'GPU_TELEMETRY_FAILED'],
  ['invalid measurement', { usedVramMiB: NaN }, 'GPU_TELEMETRY_FAILED'],
]) {
  test(name + ' retains all resources until a fresh probe passes both checks', t => {
    const { broker, peer, grant, reserve, row, sample } = setup(t)
    const key = reserve(first)
    broker.start(...key, 'worker')
    Object.assign(sample, change)
    assert.equal(broker.settle(...key, 'completed'), 'quarantined')
    const saved = row(key)
    assert.equal(saved.state, 'quarantined')
    assert.equal(saved.settled_at, null)
    assert.equal(saved.quarantine_reason, reason)
    const failure = JSON.parse(saved.reconcile_evidence_json)
    assert.equal(failure.verified, false)
    assert.equal(failure.gpuDeviceUuid, first)
    if (change.timeout) assert.equal(failure.error, 'ETIMEDOUT')
    assert.equal(peer.reserve(grant(first)).code, 'GPU_QUARANTINED')
    for (const retry of [{ computePids: [55], usedVramMiB: 101 }, { computePids: [], usedVramMiB: 118 }]) {
      Object.assign(sample, { timeout: false, uuid: first }, retry)
      assert.throws(() => peer.reconcile(...key, () => ({ verified: true, evidence: { bypass: true } })),
        { code: 'RECONCILIATION_REQUIRED' })
      assert.equal(row(key).state, 'quarantined')
      assert.equal(peer.getBrokerSnapshot(0).available.ramMiB, 2048)
    }
    sample.usedVramMiB = 117
    peer.reconcile(...key)
    assert.equal(row(key).state, 'settled')
    assert.equal(JSON.parse(row(key).reconcile_evidence_json).verified, true)
    assert.deepEqual(peer.getBrokerSnapshot().available, peer.getBrokerSnapshot().total)
    broker.settle(...reserve(first), 'cancelled')
  })
}

test('no lease is admitted without trusted idle-device telemetry', t => {
  const { broker, sample, grant } = setup(t)
  sample.timeout = true
  assert.equal(broker.reserve(grant(first)).code, 'GPU_TELEMETRY_FAILED')
  sample.timeout = false
  sample.computePids = [33]
  assert.equal(broker.reserve(grant(first)).code, 'GPU_IN_USE')
  assert.deepEqual(broker.getBrokerSnapshot().leases, [])
})

test('read-only NVIDIA host telemetry agrees on device identity across nvidia-smi and NVML', t => {
  let uuids
  try {
    uuids = nvidiaDeviceUuids()
  } catch (error) {
    if (error.code === 'ENOENT' || error.status === 6) return t.skip('No NVIDIA driver or device')
    throw error
  }
  if (!uuids.length) return t.skip('No NVIDIA UUIDs')
  for (const uuid of uuids) {
    const sample = probeGpuDeviceTelemetry(uuid)
    assert.equal(sample.uuid, uuid)
    assert.ok(sample.computePids.every(pid => Number.isSafeInteger(pid) && pid > 0))
    assert.ok(sample.totalVramMiB > 0 && sample.usedVramMiB >= 0 && sample.usedVramMiB <= sample.totalVramMiB)
    t.diagnostic(JSON.stringify(sample))
    if (process.platform === 'linux') {
      const nvml = JSON.parse(execFileSync('/usr/bin/python3', ['-IB', '-c', `
import json, sys
sys.path.insert(0, sys.argv[1])
from gpu import Nvidia
print(json.dumps(Nvidia(sys.argv[2]).sample()))
`, join(import.meta.dirname, '../host'), uuid]))
      assert.equal(nvml.uuid, uuid)
      assert.ok(Array.isArray(nvml.pids))
      t.diagnostic('NVML used MiB ' + nvml.used / 2 ** 20)
    }
  }
})

test('Python checks the bound UUID, exact VRAM threshold and PIDs before allowing reuse', () => {
  execFileSync('/usr/bin/python3', ['-IB', '-c', `
import sys
from types import SimpleNamespace
sys.path.insert(0, sys.argv[1])
import gpu
identity, other = sys.argv[2:]
sample = dict(uuid=identity, used=116 * gpu.MIB, total=2048 * gpu.MIB, pids=[])
device = SimpleNamespace(uuid=identity, minor=7, sample=lambda: sample)
assert gpu.settled(device, 100) == sample
args = gpu.devices(device)
assert '--env=CUDA_VISIBLE_DEVICES=' + identity in args
assert '--device=/dev/nvidia7' in args
for change, expected in [(dict(uuid=other), 'MONITOR_LOST'), (dict(pids=[23]), 'CONTEXT_REMAINS'),
                         (dict(used=116 * gpu.MIB + 1), 'CONTEXT_REMAINS')]:
    device.sample = lambda: sample | change
    try:
        gpu.settled(device, 100)
    except gpu.Stop as error:
        assert str(error) == expected
        if expected == 'CONTEXT_REMAINS':
            assert error.evidence['uuid'] == identity
    else:
        raise AssertionError(change)
for invalid in ['0', identity[:15], identity + ',' + other]:
    try:
        gpu.device_uuid(invalid)
    except gpu.Stop:
        continue
    raise AssertionError(invalid)
`, join(import.meta.dirname, '../host'), first, second])
})

test('the trainer propagates the lease UUID and baseline and retains supervisor failures despite a clean second probe', async t => {
  const home = mkdtempSync(join(import.meta.dirname, '.gpu-home-'))
  const previous = { HOME: process.env.HOME, GIS_RESOURCE_BROKER_DB: process.env.GIS_RESOURCE_BROKER_DB }
  process.env.HOME = home
  delete process.env.GIS_RESOURCE_BROKER_DB
  const broker = new ResourceBroker(resourceBrokerPath(), () => host,
    uuid => ({ uuid, usedVramMiB: 101, totalVramMiB: 1024, computePids: [], probedAt: new Date().toISOString() }))
  const grant = deviceUuid => ({ ...broker.estimate('standard'), gpu: { deviceUuid, backend: 'cuda', reservedVramMiB: 100 } })
  t.after(() => {
    Object.assign(process.env, previous)
    if (previous.GIS_RESOURCE_BROKER_DB === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
    broker.close()
    rmSync(home, { recursive: true, force: true })
  })
  const spawn = childProcess.spawn
  const container = 'gis-approved-0123456789abcdef0123456789abcdef'
  const driver = t.mock.method(childProcess, 'execFileSync', (command, args) => {
    assert.equal(command, 'nvidia-smi')
    assert.ok(args.includes('--id=' + second))
    return args[0].startsWith('--query-compute-apps=') ? '' : second + ', 101, 1024'
  })
  const supervisor = t.mock.method(childProcess, 'spawn', (command, args, options) => {
    assert.ok(args[1].endsWith('/host/gpu.py'))
    return spawn(command, ['-IBu', '-c', `
import json, os, sys
request = json.loads(sys.stdin.readline())
assert "gpuDeviceUuid" not in request
assert request["cgroupRamBytes"] == 512 << 20 and request["timeoutMs"] == 10000
assert os.environ["CUDA_VISIBLE_DEVICES"] == sys.argv[1]
assert os.environ["GIS_GPU_BASELINE_MIB"] == "101"
print(json.dumps(dict(event="lease", container=sys.argv[2])))
assert sys.stdin.readline().strip() == "ack"
print(json.dumps(dict(error="CONTEXT_REMAINS", evidence=dict(computePids=[22]))))
sys.exit(1)
`, second, container], options)
  })
  syncBuiltinESMExports()
  t.after(() => {
    driver.mock.restore()
    supervisor.mock.restore()
    syncBuiltinESMExports()
  })
  const request = { gpuDeviceUuid: second, cgroupRamBytes: 2 ** 31, timeoutMs: 20000, nvmlLimitBytes: 200 * 2 ** 20 }
  const signal = new AbortController().signal
  const budget = { maxCpuThreads: 1, maxRamMiB: 512, maxWallClockSec: 10, allowGpu: true }
  await assert.rejects(withWorkflowSandbox({ signal, budget, runId: 'train' }, () => superviseGpu(request, signal, () => {
    assert.equal(broker.reserve(grant(second)).code, 'GPU_BUSY')
  })), { code: 'CONTEXT_REMAINS', quarantine: { deviceUuid: second, reason: 'CONTEXT_REMAINS' } })
  const [held] = broker.getBrokerSnapshot().leases
  assert.equal(held.gpuDeviceUuid, second)
  assert.equal(held.ociContainerId, container)
  assert.equal(held.state, 'quarantined')
  assert.equal(held.quarantineReason, 'CONTEXT_REMAINS')
  assert.deepEqual(held.quarantineDetails.supervisor.computePids, [22])
  assert.equal(broker.reserve(grant(second)).code, 'GPU_QUARANTINED')
  broker.reconcile(held.leaseId, held.leaseGeneration)
  assert.deepEqual(broker.getBrokerSnapshot().leases, [])
})

test('the lease bridge rejects arbitrary commands and mismatched driver UUIDs before reservation', async () => {
  const signal = AbortSignal.timeout(1000)
  const request = { gpuDeviceUuid: first, nvmlLimitBytes: 100, cgroupRamBytes: 4096 }
  for (const patch of [{ script: 'pass' }, { mode: 'script' }, { isolationTier: 'hw_mig' }, { mode: 'train', driver: {} }]) {
    await assert.rejects(superviseGpu({ ...request, ...patch }, signal, assert.fail), { code: 'BLOCKED_NO_HW_VRAM_ISOLATION' })
  }
  await assert.rejects(superviseGpu({ ...request, mode: 'vision', driver: { uuid: second } }, signal, assert.fail),
    { code: 'CONFIG' })
})
