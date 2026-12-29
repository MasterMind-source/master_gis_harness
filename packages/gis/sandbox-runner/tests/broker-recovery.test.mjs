/** Offline operator recovery against isolated ledgers and real process lifetimes. */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, test } from 'node:test'
import { openResourceDatabase, resourceDatabaseIdentity } from '../hardware/index.mjs'
import { inspectResourceBroker, recoverResourceLease, ResourceBroker } from '../src/index.ts'

const sample = () => ({ cpu: { logicalCores: 4, availableCores: 4 }, ram: { totalMiB: 8192, availableMiB: 4096 } })
const native = { mode: 'L1_BWRAP', cgroup: false }
const oci = { mode: 'L1_OCI', cgroup: true }
const telemetry = uuid => ({ uuid, usedVramMiB: 20, totalVramMiB: 1024, computePids: [], probedAt: new Date().toISOString() })
const checks = {
  instances: () => ({ stopped: true, restartBlocked: true, evidence: 'maintenance lock' }),
  verify: ({ leaseId, leaseGeneration, runId, runtime }) => ({
    leaseId, leaseGeneration, runId, runtime: runtime ?? native,
    runtimeEvidence: 'recorded launch',
    exit: { source: 'supervisor', evidence: 'worker reaped' }, cleanup: 'scratch directory removed',
    ...runtime?.mode === 'L1_OCI' && { ociEngine: 'podman', ociContainerId: 'gis-fixture-container', containerAbsent: 'engine inventory' },
    ...runtime?.cgroup && { cgroupPath: '/sys/fs/cgroup/gis-fixture', cgroupEmpty: 'cgroup.events populated 0' },
  }),
}
const refused = { code: 'RECONCILIATION_REQUIRED' }
const inUse = { code: 'BROKER_IN_USE' }
const changed = { code: 'BROKER_FILES_CHANGED' }
const stale = { code: 'STALE_LEASE' }

function ledger(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gis-recovery-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'leases.sqlite')
}

function read(path, sql) {
  const connection = openResourceDatabase(path, true)
  try { return connection.db.prepare(sql).all() } finally { connection.close() }
}

function edit(path, sql) {
  const db = new DatabaseSync(path)
  try { db.exec(sql) } finally { db.close() }
}

async function fixture(t, { reason, gpu, runtime = native } = {}) {
  const path = ledger(t)
  const broker = new ResourceBroker(path, sample, telemetry)
  const owner = spawn(process.execPath, ['-e', 'process.stdin.resume()'])
  const closed = once(owner, 'close')
  try {
    const grant = broker.estimate('standard', { ramMiB: 512 })
    if (gpu) grant.gpu = { deviceUuid: 'GPU-1', backend: 'cuda', reservedVramMiB: 500 }
    const { leaseId, leaseGeneration } = broker.reserve(grant)
    broker.start(leaseId, leaseGeneration, 'run-1', owner.pid, runtime)
    if (reason) broker.quarantine(leaseId, leaseGeneration, reason, { stage: 'commit' })
  } finally {
    owner.stdin.end()
    broker.close()
    await closed
  }
  return path
}

function request(path, action = 'quarantine') {
  const { identity, leases: [lease] } = inspectResourceBroker(path, sample)
  return { path, identity, lease, action }
}

describe('Linux broker recovery', { skip: process.platform !== 'linux' }, () => {
  test('reserve and start bind Linux boot and procfs start ticks, live owners prevent recovery', t => {
    const path = ledger(t)
    assert.equal(inspectResourceBroker(path), undefined)
    const broker = new ResourceBroker(path, sample)
    const ownerStart = {
      bootId: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
      startTimeTicks: readFileSync('/proc/self/stat', 'utf8').split(') ').at(-1).split(' ')[19],
    }
    try {
      const { leaseId, leaseGeneration } = broker.reserve(broker.estimate('standard'))
      assert.deepEqual(broker.getBrokerSnapshot().leases[0].ownerStart, ownerStart)
      broker.start(leaseId, leaseGeneration, 'current', process.pid, native)
      assert.deepEqual(request(path).lease.ownerStart, ownerStart)
    } finally { broker.close() }
    assert.throws(() => recoverResourceLease(request(path), checks), inUse)
  })

  test('a reused PID requires full recovery evidence and the recorded boot and ticks remain fenced', async t => {
    const path = await fixture(t)
    edit(path, `UPDATE resource_leases SET owner_pid=${process.pid};
      UPDATE resource_lease_owners SET owner_pid=${process.pid}, start_time_ticks='1'`)
    const input = request(path)
    for (const change of [{ startTimeTicks: '2' }, { bootId: '00000000-0000-4000-8000-000000000000' }]) {
      const lease = { ...input.lease, ownerStart: { ...input.lease.ownerStart, ...change } }
      assert.throws(() => recoverResourceLease({ ...input, lease }, checks), stale)
    }
    assert.throws(() => recoverResourceLease(input, { ...checks, verify: () => undefined }), refused)
    assert.equal(recoverResourceLease(request(path), checks).state, 'quarantined')
  })

  test('inspection includes WAL commits without creating or mutating source sidecars', async t => {
    const path = await fixture(t)
    const dir = join(path, '..')
    const before = resourceDatabaseIdentity(path)
    assert.equal(before.wal, null)
    const snapshot = inspectResourceBroker(path, sample)
    assert.deepEqual(snapshot.available, { cpuThreads: 3, ramMiB: 3584 })
    assert.deepEqual(snapshot.identity, before)
    assert.deepEqual(readdirSync(dir), ['leases.sqlite'])
    const peer = new ResourceBroker(path, sample)
    try {
      peer.reserve(peer.estimate('standard'))
      const files = resourceDatabaseIdentity(path)
      assert.ok(files.wal)
      assert.equal(inspectResourceBroker(path, sample).leases.length, 2)
      assert.deepEqual(resourceDatabaseIdentity(path), files)
      const reader = openResourceDatabase(path, true)
      try {
        peer.reserve(peer.estimate('standard'))
        assert.throws(() => reader.check(), changed)
      } finally { reader.close() }
    } finally { peer.close() }
  })

  test('legacy rows require independent exit and cleanup even when the owner vanished', async t => {
    const path = await fixture(t)
    edit(path, 'DROP TABLE resource_lease_owners')
    const input = request(path)
    assert.equal(input.lease.ownerStart, null)
    assert.equal(input.lease.runtime, null)
    assert.equal(read(path, "SELECT name FROM sqlite_schema WHERE name='resource_lease_owners'").length, 0)
    for (const missing of ['exit', 'cleanup', 'runtimeEvidence']) {
      assert.throws(() => recoverResourceLease(request(path), {
        ...checks, verify: lease => ({ ...checks.verify(lease), [missing]: undefined }),
      }), refused)
    }
    const peer = new ResourceBroker(path, sample)
    try {
      const { leaseId, leaseGeneration } = input.lease
      assert.throws(() => peer.settle(leaseId, leaseGeneration, 'pid missing'), refused)
    } finally { peer.close() }
    assert.equal(recoverResourceLease(request(path), checks).state, 'quarantined')
    assert.throws(() => recoverResourceLease(request(path, 'settle'), {
      ...checks, verify: lease => ({ ...checks.verify(lease), runtime: oci, containerAbsent: 'empty', cgroupEmpty: 'empty' }),
    }), refused)
    assert.equal(recoverResourceLease(request(path, 'settle'), checks).state, 'settled')
  })

  test('operator quarantine binds both runtime targets when the legacy owner table is absent', async t => {
    const path = await fixture(t)
    edit(path, 'DROP TABLE resource_lease_owners')
    const targets = { ociContainerId: 'gis-target-a', cgroupPath: '/sys/fs/cgroup/gis-target-a' }
    const verify = lease => ({
      ...checks.verify(lease), runtime: oci, ociEngine: 'podman', ...targets,
      containerAbsent: 'container inventory', cgroupEmpty: 'cgroup absent',
    })
    for (const target of Object.keys(targets)) {
      assert.throws(() => recoverResourceLease(request(path), {
        ...checks, verify: lease => ({ ...verify(lease), [target]: undefined }),
      }), refused)
    }
    assert.equal(recoverResourceLease(request(path), { ...checks, verify }).state, 'quarantined')
    const quarantined = request(path, 'settle')
    assert.deepEqual({ ociContainerId: quarantined.lease.ociContainerId, cgroupPath: quarantined.lease.cgroupPath }, targets)
    for (const other of [{ ociContainerId: 'gis-target-b' }, { cgroupPath: '/sys/fs/cgroup/gis-target-b' }]) {
      assert.throws(() => recoverResourceLease(quarantined, {
        ...checks, verify: lease => ({ ...verify(lease), ...other }),
      }), refused)
    }
    assert.equal(request(path).lease.state, 'quarantined')
    assert.equal(read(path, 'SELECT * FROM resource_recovery_audit').length, 1)
    assert.equal(recoverResourceLease(quarantined, { ...checks, verify }).state, 'settled')
  })

  test('settlement uses the OCI engine and canonical Docker socket bound at quarantine', async t => {
    const socketDir = join(ledger(t), '..')
    const [socketA, socketB] = ['a.sock', 'b.sock'].map(name => join(socketDir, name))
    for (const socket of [socketA, socketB]) {
      const server = createServer().listen(socket)
      await once(server, 'listening')
      t.after(() => new Promise(resolve => server.close(resolve)))
    }
    const alias = join(socketDir, 'alias.sock')
    symlinkSync(socketA, alias)
    const podman = { ociEngine: 'podman' }
    const docker = { ociEngine: 'docker', dockerSocket: alias }
    const otherDocker = { ...docker, dockerSocket: socketB }
    for (const [original, mismatches] of [[podman, [docker]], [docker, [podman, otherDocker]]]) {
      const path = await fixture(t, { runtime: { mode: 'L1_OCI', cgroup: false } })
      const recover = (action, target) => recoverResourceLease(request(path, action), {
        ...checks, verify: lease => ({ ...checks.verify(lease), ...target }),
      })
      assert.equal(recover('quarantine', original).state, 'quarantined')
      const { lease } = request(path)
      assert.equal(lease.ociEngine, original.ociEngine)
      assert.equal(lease.dockerSocket, original.dockerSocket ? realpathSync(socketA) : null)
      for (const other of mismatches) assert.throws(() => recover('settle', other), refused)
      assert.equal(inspectResourceBroker(path, sample).available.ramMiB, 3584)
      assert.equal(read(path, 'SELECT * FROM resource_recovery_audit').length, 1)
      assert.equal(recover('settle', original.dockerSocket ? { ...original, dockerSocket: socketA } : original).state, 'settled')
    }

    const path = await fixture(t, {
      runtime: { mode: 'L1_OCI', cgroup: false, ociContainerId: 'gis-fixture-container', ...docker },
      reason: 'MONITOR_LOST',
    })
    assert.equal(request(path).lease.dockerSocket, realpathSync(socketA))
    const settle = target => recoverResourceLease(request(path, 'settle'), {
      ...checks, verify: lease => ({ ...checks.verify(lease), ...target, runtimeEvidence: undefined }),
    })
    assert.throws(() => settle(podman), refused)
    assert.throws(() => settle(otherDocker), refused)
    assert.equal(settle(docker).state, 'settled')
  })

  test('owners from the prior schema retain their isolation and require a runtime reference', async t => {
    const path = await fixture(t)
    for (const column of ['oci_container_id', 'cgroup_path', 'oci_engine', 'docker_socket']) {
      edit(path, `ALTER TABLE resource_lease_owners DROP COLUMN ${column}`)
    }
    const input = request(path)
    assert.deepEqual(input.lease.runtime, native)
    assert.equal(input.lease.ociContainerId, null)
    assert.equal(input.lease.cgroupPath, null)
    assert.throws(() => recoverResourceLease(input, {
      ...checks, verify: lease => ({ ...checks.verify(lease), runtimeEvidence: undefined }),
    }), refused)
    const peer = new ResourceBroker(path, sample)
    try { assert.deepEqual(peer.getBrokerSnapshot().leases[0].runtime, native) } finally { peer.close() }
    const names = read(path, "SELECT name FROM pragma_table_info('resource_lease_owners')").map(row => row.name)
    for (const column of ['oci_container_id', 'cgroup_path', 'oci_engine', 'docker_socket']) assert.ok(names.includes(column))
    assert.equal(recoverResourceLease(request(path), checks).state, 'quarantined')
  })

  test('a legacy rollback-mode database retains its journal mode through inspection and recovery', async t => {
    const path = await fixture(t)
    edit(path, 'DROP TABLE resource_lease_owners; PRAGMA journal_mode=DELETE')
    const input = request(path)
    assert.equal(input.identity.wal, null)
    assert.equal(recoverResourceLease(input, checks).state, 'quarantined')
    assert.equal(recoverResourceLease(request(path, 'settle'), checks).state, 'settled')
    assert.equal(read(path, 'PRAGMA journal_mode')[0].journal_mode, 'delete')
    assert.deepEqual(readdirSync(join(path, '..')), ['leases.sqlite'])
  })

  test('running requires two inspected transitions and each commit appends audit evidence', async t => {
    const path = await fixture(t)
    const input = request(path)
    assert.throws(() => recoverResourceLease({ ...input, action: 'settle' }, checks), stale)
    assert.deepEqual(recoverResourceLease(input, checks), { state: 'quarantined', recoveryId: 1 })
    assert.equal(inspectResourceBroker(path, sample).available.ramMiB, 3584)
    assert.throws(() => recoverResourceLease(input, checks), changed)
    assert.deepEqual(recoverResourceLease(request(path, 'settle'), checks), { state: 'settled', recoveryId: 2 })
    assert.equal(inspectResourceBroker(path, sample).available.ramMiB, 4096)
    const rows = read(path, 'SELECT * FROM resource_recovery_audit ORDER BY recovery_id')
    assert.deepEqual(rows.map(r => [r.prior_state, r.next_state]), [['running', 'quarantined'], ['quarantined', 'settled']])
    assert.deepEqual(JSON.parse(rows[0].lease_json).ownerStart, input.lease.ownerStart)
  })

  test('a stopped-instance claim cannot override an idle peer or loss of restart inhibition', async t => {
    const path = await fixture(t)
    const peer = new ResourceBroker(path, sample)
    try { assert.throws(() => recoverResourceLease(request(path), checks), inUse) } finally { peer.close() }
    let calls = 0
    assert.throws(() => recoverResourceLease(request(path), {
      ...checks, instances: () => ({ ...checks.instances(), restartBlocked: ++calls === 1 }),
    }), inUse)
    assert.equal(calls, 2)
    assert.equal(request(path).lease.state, 'running')
  })

  test('a crashed writer leaves recoverable WAL commits and inspection cannot release the recovery lock', async t => {
    const path = await fixture(t)
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { DatabaseSync } from 'node:sqlite'
      const db = new DatabaseSync(process.argv[1])
      db.exec("UPDATE resource_leases SET heartbeat_at=42")
      process.exit(0)
    `, path])
    const input = request(path)
    assert.ok(input.identity.wal)
    assert.equal(input.lease.heartbeatAt, 42)
    const result = recoverResourceLease(input, { ...checks, verify(lease) {
      assert.equal(request(path).lease.heartbeatAt, 42)
      const error = execFileSync(process.execPath, ['--input-type=module', '-e', `
        import { DatabaseSync } from 'node:sqlite'
        const db = new DatabaseSync(process.argv[1])
        try { db.exec('BEGIN IMMEDIATE') } catch (error) { console.log(error.errcode) }
        db.close()
      `, path], { encoding: 'utf8' })
      assert.equal(error.trim(), '5')
      return checks.verify(lease)
    } })
    assert.equal(result.state, 'quarantined')
    assert.equal(request(path).lease.heartbeatAt, 42)
  })

  test('a file change during verification vetoes the transaction before updating', async t => {
    const path = await fixture(t)
    assert.throws(() => recoverResourceLease(request(path), { ...checks, verify(lease) {
      utimesSync(path, 1, 1)
      return checks.verify(lease)
    } }), changed)
    assert.equal(request(path).lease.state, 'running')
  })

  test('cgroup use is checked independently of OCI and PID-only evidence is refused', async t => {
    for (const runtime of [{ mode: 'L1_OCI', cgroup: false }, { mode: 'L1_BWRAP', cgroup: true }]) {
      const path = await fixture(t, { runtime })
      assert.throws(() => recoverResourceLease(request(path), {
        ...checks, verify: lease => ({ ...checks.verify(lease), exit: { source: 'pid', evidence: 'ESRCH' } }),
      }), refused)
      assert.equal(recoverResourceLease(request(path), checks).state, 'quarantined')
    }
  })

  test('a failed audit append rolls back the lease update', async t => {
    const path = await fixture(t)
    recoverResourceLease(request(path), checks)
    edit(path, 'CREATE TRIGGER ignore_audit BEFORE INSERT ON resource_recovery_audit BEGIN SELECT RAISE(IGNORE); END')
    assert.throws(() => recoverResourceLease(request(path, 'settle'), checks), stale)
    assert.equal(request(path).lease.state, 'quarantined')
    assert.equal(read(path, 'SELECT * FROM resource_recovery_audit').length, 1)
  })

  test('file replacement, link substitution and WAL timestamp drift invalidate confirmation', async t => {
    const path = await fixture(t)
    const input = request(path)
    renameSync(path, path + '.old')
    copyFileSync(path + '.old', path)
    assert.throws(() => recoverResourceLease(input, checks), changed)
    symlinkSync(path, path + '.link')
    assert.throws(() => inspectResourceBroker(path + '.link'), { code: 'UNSAFE_BROKER_FILE' })
    const peer = new ResourceBroker(path, sample)
    try {
      peer.reserve(peer.estimate('standard'))
      const live = request(path)
      utimesSync(path + '-wal', 1, 1)
      assert.throws(() => recoverResourceLease(live, checks), changed)
    } finally { peer.close() }
  })

  test('all confirmed fields are fenced and a suppressed conditional update rolls back', async t => {
    const path = await fixture(t)
    const { lease } = request(path)
    for (const [key, value] of Object.entries({
      leaseId: 'other', leaseGeneration: 999, state: 'reserved', runId: 'another', heartbeatAt: 1,
      ownerPid: 1, ownerStart: null, runtime: oci,
    })) {
      assert.throws(() => recoverResourceLease({ ...request(path), lease: { ...lease, [key]: value } }, checks), stale)
    }
    edit(path, 'CREATE TRIGGER ignore_recovery BEFORE UPDATE ON resource_leases BEGIN SELECT RAISE(IGNORE); END')
    assert.throws(() => recoverResourceLease(request(path), checks), stale)
    assert.equal(request(path).lease.state, 'running')
    assert.equal(read(path, "SELECT name FROM sqlite_schema WHERE name='resource_recovery_audit'").length, 0)
  })

  test('unknown publication requires both cleanup and publication records and retains the original details', async t => {
    const path = await fixture(t, { reason: 'OUTCOME_UNKNOWN' })
    const settle = verify => recoverResourceLease(request(path, 'settle'), { ...checks, verify })
    assert.throws(() => settle(checks.verify), refused)
    const publication = { disposition: 'not-published', evidence: 'target absent' }
    assert.throws(() => settle(lease => ({ ...checks.verify(lease), publication, cleanup: '' })), refused)
    settle(lease => ({ ...checks.verify(lease), publication }))
    const [row] = read(path, 'SELECT * FROM resource_leases')
    assert.equal(row.quarantine_reason, 'OUTCOME_UNKNOWN')
    assert.deepEqual(JSON.parse(row.quarantine_details_json), { stage: 'commit' })
    const evidence = JSON.parse(row.reconcile_evidence_json)
    assert.deepEqual(evidence.publication, publication)
    assert.equal(evidence.cleanup, 'scratch directory removed')
  })

  test('OCI and cgroup checks follow recorded isolation and live GPU telemetry vetoes release', async t => {
    const ociContainerId = 'gis-actual-container'
    const cgroupPath = '/sys/fs/cgroup/gis-actual'
    const path = await fixture(t, { runtime: { ...oci, ociEngine: 'podman', cgroupPath }, gpu: true })
    const { leaseId, leaseGeneration } = request(path).lease
    const peer = new ResourceBroker(path, sample, telemetry)
    try {
      peer.bindOciContainer(leaseId, leaseGeneration, ociContainerId)
      assert.throws(() => peer.bindOciContainer(leaseId, leaseGeneration, 'different-container'), stale)
      peer.quarantine(leaseId, leaseGeneration, 'MONITOR_LOST')
    } finally { peer.close() }
    assert.equal(request(path).lease.ociContainerId, ociContainerId)
    assert.equal(request(path).lease.cgroupPath, cgroupPath)
    const verify = lease => ({ ...checks.verify(lease), runtimeEvidence: undefined, ociContainerId, cgroupPath })
    const settle = extra => recoverResourceLease(request(path, 'settle'), { ...checks, probeGpu: telemetry, ...extra })
    for (const patch of [
      { containerAbsent: undefined }, { cgroupEmpty: undefined }, { runtime: native }, { runId: 'other' },
      { ociContainerId: 'different-container' }, { cgroupPath: '/sys/fs/cgroup/different' }, { cgroupPath: cgroupPath + ' ' },
    ]) {
      assert.throws(() => settle({ verify: lease => ({ ...verify(lease), ...patch }) }), refused)
    }
    assert.throws(() => settle({ verify, probeGpu: uuid => ({ ...telemetry(uuid), computePids: [1] }) }), refused)
    assert.equal(request(path).lease.state, 'quarantined')
    assert.equal(settle({ verify }).state, 'settled')
    const [audit] = read(path, 'SELECT * FROM resource_recovery_audit')
    assert.equal(JSON.parse(audit.evidence_json).gpu.verified, true)
  })
})
