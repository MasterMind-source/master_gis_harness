/** Rehearse the broker CLI against copied ledgers and bounded local runtime probes. */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statfsSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { openResourceDatabase } from '../hardware/index.mjs'

const cli = fileURLToPath(new URL('../src/broker-cli.ts', import.meta.url))
const brokerModule = new URL('../src/resource-broker.ts', import.meta.url).href
const uuid = 'GPU-12345678-0000-0000-0000-123456789abc'
const evidence = [
  '--maintenance-evidence', 'fixture service stop and restart fence',
  '--exit-source', 'supervisor', '--exit-evidence', 'fixture supervisor exited and worker reaped',
  '--cleanup-evidence', 'fixture scratch verified absent',
]

function copyFixture(specs) {
  const directory = mkdtempSync(join(tmpdir(), 'gis-broker-cli-'))
  const source = join(directory, 'seed.sqlite')
  const path = join(directory, 'rehearsal.sqlite')
  execFileSync(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', `
    import { ResourceBroker } from ${JSON.stringify(brokerModule)}
    const host = () => ({ cpu: { logicalCores: 4, availableCores: 4 }, ram: { totalMiB: 8192, availableMiB: 4096 } })
    const telemetry = uuid => ({ uuid, usedVramMiB: 20, totalVramMiB: 1024, computePids: [], probedAt: new Date().toISOString() })
    const broker = new ResourceBroker(process.argv[1], host, telemetry)
    try {
      for (const { name, reason, runtime, gpu, reserved } of JSON.parse(process.argv[2])) {
        const grant = broker.estimate('standard', { ramMiB: 512 })
        if (gpu) grant.gpu = { deviceUuid: ${JSON.stringify(uuid)}, backend: 'cuda', reservedVramMiB: 500 }
        const { ok, leaseId, leaseGeneration } = broker.reserve(grant)
        if (!ok) throw new Error('Fixture reservation refused')
        if (!reserved) broker.start(leaseId, leaseGeneration, name, process.pid, runtime)
        if (reason) broker.quarantine(leaseId, leaseGeneration, reason, { stage: 'commit' })
      }
    } finally {
      broker.close()
    }
  `, source, JSON.stringify(specs)], { stdio: ['ignore', 'pipe', 'pipe'] })
  copyFileSync(source, path)
  const env = { ...process.env, GIS_RESOURCE_BROKER_DB: path }
  return { path, source, directory, env }
}

function invoke({ env }, ...args) {
  const result = spawnSync(process.execPath, ['--import', 'tsx/esm', cli, ...args], { env, encoding: 'utf8' })
  assert.ifError(result.error)
  return result
}

function success(result) {
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

function refused(result, code) {
  assert.equal(result.status, 1, result.stderr)
  assert.equal(result.stdout, '')
  const report = result.stderr.split('\n').find(line => line.startsWith('{"code"'))
  assert.equal(JSON.parse(report).code, code)
}

function inspect(fixture) {
  return JSON.parse(success(invoke(fixture, 'inspect', '--db', fixture.path, '--json')))
}

function target(fixture, name) {
  const lease = inspect(fixture).leases.find(row => row.runId === name)
  assert.ok(lease)
  return lease
}

function transition(fixture, action, { leaseId, confirmation }, ...args) {
  return invoke(fixture, action, '--db', fixture.path, '--lease', leaseId, '--confirm', confirmation, ...args)
}

function query(path, sql) {
  const connection = openResourceDatabase(path, true)
  try { return connection.db.prepare(sql).all() } finally { connection.close() }
}

function audits(path) {
  return query(path, 'SELECT * FROM resource_recovery_audit ORDER BY recovery_id')
}

function fakeProbe(fixture, command, body) {
  const target = join(fixture.directory, command)
  writeFileSync(target, `#!${process.execPath}\n${body}\n`, { mode: 0o700 })
  fixture.env.PATH = `${fixture.directory}:${process.env.PATH}`
}

const native = { mode: 'L1_BWRAP', cgroup: false }
const runtimeEvidence = ['--runtime-evidence', 'fixture recorded launch']

describe('Linux broker operator CLI', { skip: process.platform !== 'linux' }, () => {
  test('inspects a copy and requires fresh confirmation for quarantine and settlement', () => {
    const fixture = copyFixture([{ name: 'dead-native', runtime: native }, { reserved: true }])
    const seed = readFileSync(fixture.source)
    const copied = readFileSync(fixture.path)
    const initial = JSON.parse(success(invoke(fixture, '--json')))
    const lease = initial.leases.find(row => row.runId === 'dead-native')
    assert.equal(initial.path, fixture.path)
    assert.ok(initial.identity.db.ino)
    assert.equal(initial.identity.wal, null)
    assert.equal(initial.available.ramMiB, Math.max(0, initial.total.ramMiB - 1024))
    assert.equal(lease.state, 'running')
    assert.throws(() => process.kill(lease.ownerPid, 0), { code: 'ESRCH' })
    assert.match(success(invoke(fixture, 'inspect', '--db', fixture.path)), /DB identity .*[\s\S]*WAL identity null[\s\S]*MiB RAM[\s\S]*running /u)
    assert.deepEqual(readFileSync(fixture.path), copied)
    assert.equal(existsSync(fixture.path + '-wal'), false)
    refused(invoke(fixture, 'inspect', '--db', join(fixture.directory, 'missing.sqlite')), 'BROKER_NOT_FOUND')

    refused(invoke(fixture, 'quarantine', '--db', fixture.path, '--lease', lease.leaseId, ...evidence), 'USAGE')
    refused(transition(fixture, 'quarantine', lease, '--json'), 'USAGE')
    refused(transition(fixture, 'settle', lease, '--json', ...evidence), 'STALE_LEASE')
    assert.equal(query(fixture.path, "SELECT name FROM sqlite_schema WHERE name = 'resource_recovery_audit'").length, 0)

    const unrelated = ['--oci-engine', 'podman', '--container', 'unrelated', '--cgroup-path', '/not-a-cgroup']
    refused(transition(fixture, 'quarantine', lease, '--json', ...evidence, ...unrelated), 'USAGE')
    assert.deepEqual(JSON.parse(success(transition(fixture, 'quarantine', lease, '--json',
      ...evidence, ...runtimeEvidence, ...unrelated))),
      { leaseId: lease.leaseId, state: 'quarantined', recoveryId: 1 })
    refused(transition(fixture, 'settle', lease, '--json', ...evidence), 'STALE_CONFIRMATION')
    const quarantined = target(fixture, 'dead-native')
    assert.equal(quarantined.state, 'quarantined')
    assert.match(success(transition(fixture, 'settle', quarantined, ...evidence, ...runtimeEvidence, ...unrelated)),
      /settled \(recovery audit 2\)/u)

    const reserved = target(fixture, null)
    assert.equal(reserved.state, 'reserved')
    const legacy = ['--runtime', 'host', '--cgroup-mode', 'none', '--runtime-evidence', 'fixture reservation never launched']
    success(transition(fixture, 'quarantine', reserved, ...evidence, ...legacy))
    success(transition(fixture, 'settle', target(fixture, null), ...evidence, ...legacy))
    assert.deepEqual(inspect(fixture).leases, [])
    const rows = audits(fixture.path)
    assert.deepEqual(rows.map(row => [row.prior_state, row.next_state]), [
      ['running', 'quarantined'], ['quarantined', 'settled'], ['reserved', 'quarantined'], ['quarantined', 'settled'],
    ])
    const first = JSON.parse(rows[0].evidence_json)
    assert.deepEqual(first.runtime, native)
    assert.equal(first.containerAbsent, undefined)
    assert.equal(first.cgroupEmpty, undefined)
    assert.deepEqual(JSON.parse(rows[0].files_json), initial.identity)
    assert.deepEqual(readFileSync(fixture.source), seed)
  })

  test('retains an unknown outcome until separate cleanup and publication evidence are supplied', () => {
    const fixture = copyFixture([{ name: 'unknown', runtime: native, reason: 'OUTCOME_UNKNOWN' }])
    const lease = target(fixture, 'unknown')
    assert.match(success(invoke(fixture)), /quarantined .*OUTCOME_UNKNOWN/u)
    refused(transition(fixture, 'settle', lease, '--json', ...evidence, ...runtimeEvidence), 'RECONCILIATION_REQUIRED')
    const publication = ['--publication', 'not-published', '--publish-evidence', 'fixture target absent after commit failure']
    refused(transition(fixture, 'settle', target(fixture, 'unknown'), '--json', ...evidence.slice(0, -2), ...publication), 'USAGE')
    success(transition(fixture, 'settle', target(fixture, 'unknown'), '--json', ...evidence, ...runtimeEvidence, ...publication))
    const [audit] = audits(fixture.path)
    const recorded = JSON.parse(audit.evidence_json)
    assert.equal(recorded.cleanup, evidence.at(-1))
    assert.deepEqual(recorded.publication, { disposition: 'not-published', evidence: publication.at(-1) })
    assert.deepEqual(JSON.parse(audit.lease_json).quarantineDetails, { stage: 'commit' })
    assert.equal(audit.next_state, 'settled')
  })

  test('looks up only the OCI target and uses fresh device-scoped GPU telemetry for settlement', () => {
    const container = 'gis-task-0123456789abcdef0123456789abcdef'
    const fixture = copyFixture([{
      name: 'oci-gpu', reason: 'MONITOR_LOST',
      runtime: { mode: 'L1_OCI', cgroup: false, ociEngine: 'podman', ociContainerId: container }, gpu: true,
    }])
    const trace = join(fixture.directory, 'probe.log')
    const traceInvocation = `require('node:fs').appendFileSync(${JSON.stringify(trace)}, JSON.stringify(process.argv.slice(2)) + '\\n')`
    const runtime = ['--oci-engine', 'podman', '--container', container, '--cgroup-path', '/not-a-cgroup']
    fakeProbe(fixture, 'podman', `${traceInvocation}\nconsole.log('existing container')`)
    const lease = target(fixture, 'oci-gpu')
    assert.equal(lease.ociContainerId, container)
    refused(transition(fixture, 'settle', lease, '--json', ...evidence, '--oci-engine', 'podman',
      '--container', 'different-container'), 'RUNTIME_CHECK_FAILED')
    assert.equal(existsSync(trace), false)
    refused(transition(fixture, 'settle', target(fixture, 'oci-gpu'), '--json', ...evidence, ...runtime), 'RUNTIME_CHECK_FAILED')
    fakeProbe(fixture, 'podman', traceInvocation)
    const gpu = `${traceInvocation}
      if (process.argv[2].startsWith('--query-gpu=')) console.log('${uuid},20,1024')
    `
    fakeProbe(fixture, 'nvidia-smi', `${gpu} else console.log('${uuid},123')`)
    refused(transition(fixture, 'settle', target(fixture, 'oci-gpu'), '--json', ...evidence, ...runtime), 'RECONCILIATION_REQUIRED')
    fakeProbe(fixture, 'nvidia-smi', gpu)
    success(transition(fixture, 'settle', target(fixture, 'oci-gpu'), '--json', ...evidence, ...runtime))
    const [audit] = audits(fixture.path)
    const recorded = JSON.parse(audit.evidence_json)
    assert.equal(recorded.gpu.verified, true)
    assert.match(recorded.containerAbsent, new RegExp(container, 'u'))
    assert.equal(recorded.cgroupEmpty, undefined)
    const calls = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    const expected = ['--remote=false', 'container', 'ls', '--all', '--quiet', '--no-trunc', '--filter', `name=^/?${container}$`]
    assert.deepEqual(calls.filter(args => args[0] === '--remote=false'), [expected, expected, expected])
    assert.equal(calls.filter(args => args.includes(`--id=${uuid}`)).length, 4)
  })

  test('settlement refuses another container before probing it when quarantine supplied the target', t => {
    const fixture = copyFixture([{ name: 'unrecorded-container', runtime: { mode: 'L1_OCI', cgroup: false } }])
    t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
    const trace = join(fixture.directory, 'probe.log')
    fakeProbe(fixture, 'podman', `require('node:fs').appendFileSync(${JSON.stringify(trace)}, process.argv.at(-1) + '\\n')`)
    const flags = [...evidence, '--oci-engine', 'podman']
    const lease = target(fixture, 'unrecorded-container')
    assert.equal(lease.ociContainerId, null)
    success(transition(fixture, 'quarantine', lease, ...flags, ...runtimeEvidence, '--container', 'gis-target-a'))
    const quarantined = target(fixture, 'unrecorded-container')
    assert.equal(quarantined.ociContainerId, 'gis-target-a')
    refused(transition(fixture, 'settle', quarantined, ...flags, '--container', 'gis-target-b'), 'RUNTIME_CHECK_FAILED')
    assert.equal(audits(fixture.path).length, 1)
    success(transition(fixture, 'settle', quarantined, ...flags, '--container', 'gis-target-a'))
    assert.equal(readFileSync(trace, 'utf8'), 'name=^/?gis-target-a$\nname=^/?gis-target-a$\n')
  })

  test('settlement rejects a different OCI engine or Docker socket before probing', async t => {
    const container = 'gis-target'
    const runtime = { mode: 'L1_OCI', cgroup: false, ociContainerId: container }
    const fixture = copyFixture([{ name: 'podman-run', runtime }, { name: 'docker-run', runtime }])
    t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
    const trace = join(fixture.directory, 'probe.log')
    const [socketA, socketB] = ['a.sock', 'b.sock'].map(name => join(fixture.directory, name))
    for (const socket of [socketA, socketB]) {
      const server = createServer().listen(socket)
      await once(server, 'listening')
      t.after(() => new Promise(resolve => server.close(resolve)))
    }
    const alias = join(fixture.directory, 'alias.sock')
    symlinkSync(socketA, alias)
    const log = `require('node:fs').appendFileSync(${JSON.stringify(trace)}, process.argv[2] + '\\n')`
    for (const engine of ['podman', 'docker']) fakeProbe(fixture, engine, log)
    const flags = [...evidence, '--container', container, '--oci-engine']
    const podman = [...flags, 'podman']
    const docker = socket => [...flags, 'docker', '--oci-socket', socket]

    success(transition(fixture, 'quarantine', target(fixture, 'podman-run'), ...podman, ...runtimeEvidence))
    const podmanLease = target(fixture, 'podman-run')
    assert.equal(podmanLease.ociEngine, 'podman')
    refused(transition(fixture, 'settle', podmanLease, ...docker(socketA)), 'RUNTIME_CHECK_FAILED')
    success(transition(fixture, 'settle', podmanLease, ...podman))

    success(transition(fixture, 'quarantine', target(fixture, 'docker-run'), ...docker(alias), ...runtimeEvidence))
    const dockerLease = target(fixture, 'docker-run')
    const endpoint = realpathSync(socketA)
    assert.equal(dockerLease.ociEngine, 'docker')
    assert.equal(dockerLease.dockerSocket, endpoint)
    refused(transition(fixture, 'settle', dockerLease, ...podman), 'RUNTIME_CHECK_FAILED')
    refused(transition(fixture, 'settle', dockerLease, ...docker(socketB)), 'RUNTIME_CHECK_FAILED')
    assert.equal(audits(fixture.path).length, 3)
    success(transition(fixture, 'settle', dockerLease, ...docker(socketA)))
    assert.deepEqual(readFileSync(trace, 'utf8').trimEnd().split('\n'), [
      '--remote=false', '--remote=false', `--host=unix://${endpoint}`, `--host=unix://${endpoint}`,
    ])
    assert.deepEqual(inspect(fixture).leases, [])
  })

  test('checks a recorded cgroup independently of OCI', {
    skip: process.platform !== 'linux' || !existsSync('/sys/fs/cgroup') || statfsSync('/sys/fs/cgroup').type !== 0x63677270,
  }, () => {
    const cgroup = `/sys/fs/cgroup/gis-cli-rehearsal-${randomUUID()}`
    const fixture = copyFixture([{ name: 'native-cgroup', runtime: { ...native, cgroup: true, cgroupPath: cgroup } }])
    const lease = target(fixture, 'native-cgroup')
    assert.equal(lease.cgroupPath, cgroup)
    refused(transition(fixture, 'quarantine', lease, '--json', ...evidence, '--cgroup-path', cgroup + '-different'),
      'RUNTIME_CHECK_FAILED')
    success(transition(fixture, 'quarantine', target(fixture, 'native-cgroup'), '--json', ...evidence, '--cgroup-path', cgroup))
    const [audit] = audits(fixture.path)
    const recorded = JSON.parse(audit.evidence_json)
    assert.equal(recorded.cgroupEmpty, cgroup + ': cgroup absent')
    assert.equal(recorded.containerAbsent, undefined)
  })
})
