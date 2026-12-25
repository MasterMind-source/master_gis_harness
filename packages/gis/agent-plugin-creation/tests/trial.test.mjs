import assert from 'node:assert/strict'
import { ChildProcess, execFileSync } from 'node:child_process'
import { channel } from 'node:diagnostics_channel'
import { readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import {
  auditExtension, confirmAndMountExtension, inspectExtensionPayload, projectAuditDiagnostics, projectTrialDiagnostics,
  runExtensionTrial, trialPlugin, verifyExtensionSnapshot, verifyTrialReceipt,
} from '../src/index.ts'
import { sha } from '../src/integrity.ts'

const script = `from pathlib import Path

def run(request):
    assert request['protocol'] == 'gis.extension.invoke.v1'
    assert request['kind'] == 'operator'
    assert Path(__file__).resolve() == Path('/extension/sample/task.py')
    assert not Path('/extension/manifest.json').exists()
    data = Path(request['inputs']['sample.txt']).read_text()
    total = int(data) + request['params']['delta']
    Path(request['output_dir'], 'total.txt').write_text(str(total))
    return {'value': {'total': total}, 'files': ['total.txt']}
`
async function fixture(t, body = script) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'creation-test-'))
  const source = join(root, 'source')
  const entry = join(source, 'sample/task.py')
  await mkdir(join(source, 'sample'), { recursive: true })
  await writeFile(entry, body)
  const temp = join(root, 'temp')
  await mkdir(temp)
  const originals = {
    TMPDIR: temp, GIS_RESOURCE_BROKER_DB: join(root, 'broker.sqlite'),
  }
  for (const [key, value] of Object.entries(originals)) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  await mkdir(join(root, 'snapshots'))
  await mkdir(join(root, 'keys'))
  const key = join(root, 'keys/ed25519-private.pem')
  await writeFile(key, 'unusable permanent key', { mode: 0o600 })
  await writeFile(join(root, 'active.json'), 'unchanged')
  t.after(async () => {
    try {
      assert.deepEqual(await readdir(temp), [])
      assert.deepEqual(await readdir(join(root, 'snapshots')), [])
      assert.equal(await readFile(join(root, 'active.json'), 'utf8'), 'unchanged')
      assert.equal(await readFile(key, 'utf8'), 'unusable permanent key')
      assert.deepEqual(await readdir(join(root, 'keys')), ['ed25519-private.pem'])
    } finally {
      await rm(root, { force: true, recursive: true })
    }
  })
  const descriptor = {
    extension_id: 'trial-test', version: '1', capability_tags: ['test'], kind: 'operator',
    entrypoint: { runtime: 'python', module: 'sample.task', callable: 'run' },
    schema: { type: 'object', properties: { delta: { type: 'integer' } }, required: ['delta'] },
    contract: { output_schema: { type: 'object', properties: { total: { type: 'integer' } }, required: ['total'] } },
    image_profile: 'cpu', created_at: '2026-12-20T01:00:00Z',
  }
  return { root, entry, temp, request: { source, descriptor, params: { delta: 2 }, inputs: { 'sample.txt': '40' } } }
}

test('AST audit rejects aliases, reflection, environment and forbidden imports across the complete payload', async t => {
  const { request } = await fixture(t)
  const lines = [
    ['from subprocess import Popen as launch', 'PROCESS'],
    ['import socket as net', 'NETWORK'],
    ['pickle.loads(data)', 'DESERIALIZATION'],
    ['eval("1")', 'DYNAMIC_CODE'],
    ['__import__("os")', 'DYNAMIC_CODE'],
    ['getattr(__builtins__, "eval")', 'DYNAMIC_CODE'],
    ['open("/config/.env").read()', 'SECRET'],
    ['open("." + "env").read()', 'SECRET'],
    ['from os import getenv as env', 'SECRET'],
    ['o.execve(path, args, {})', 'PROCESS'],
    ['import os as o; o.environ.get("TOKEN")', 'SECRET'],
    ['from os import spawnv as sv', 'PROCESS'],
    ['o.system("false")', 'PROCESS'],
    ['from ctypes import CDLL', 'NATIVE'],
    ['import importlib as loader', 'DYNAMIC_CODE'],
    ['from pathlib import Path; Path("id_ed25519").read_bytes()', 'SECRET'],
    ['from http.client import HTTPConnection', 'NETWORK'],
    ['from _pickle import loads', 'DESERIALIZATION'],
    ['import cffi, ftplib, requests, urllib, aiohttp, httpx, marshal, shelve, pty', 'NATIVE'],
  ]
  await writeFile(join(request.source, 'unused.py'), lines.map(([source]) => source).join('\n'))
  const audit = await auditExtension(request.source, request.descriptor)
  assert.equal(audit.passed, false)
  for (const [i, [, rule]] of lines.entries())
    assert.ok(audit.findings.some(f => f.rule === rule && f.line === i + 1 && f.file === 'unused.py'
      && f.severity === 'error' && f.detail), rule + ' at line ' + (i + 1))
  const denied = await runExtensionTrial(request)
  assert.deepEqual(denied.audit, audit)
  assert.equal(denied.executed, false)
  assert.equal(denied.passed, false)
  assert.equal(denied.sandbox, undefined)
  assert.equal(denied.error.phase, 'audit')
  const projected = projectTrialDiagnostics(denied)
  assert.equal(projected.selfRepair, 'stop')
  assert.deepEqual(projected.audit.findings, projectAuditDiagnostics(audit).findings)
  assert.deepEqual(projected.audit.findings[0], {
    rule: 'PROCESS', severity: 'error', file: 'unused.py', line: 1, detail: 'Process creation is forbidden.',
  })
})

test('projects a real syntax failure for one repair and stops on sensitive metadata', async t => {
  const { request } = await fixture(t, 'def run(:\n')
  const failed = await runExtensionTrial(request)
  assert.deepEqual(projectTrialDiagnostics(failed), {
    passed: false, selfRepair: 'once',
    error: { phase: 'audit', code: 'AUDIT_REQUIRED', detail: 'The candidate requires a passing audit.' },
    audit: { findings: [
      { rule: 'SYNTAX', severity: 'error', file: 'sample/task.py', line: 1, detail: 'Use valid UTF-8 Python source.' },
    ] },
  })
  const descriptor = { ...request.descriptor, contract: { text: '-----BEGIN PRIVATE KEY-----' } }
  const refused = projectTrialDiagnostics(await runExtensionTrial({ ...request, descriptor }))
  assert.deepEqual(refused.error, { phase: 'contract', code: 'SECRET_DENIED', detail: 'Sensitive material was refused.' })
  assert.equal(refused.selfRepair, 'stop')
})

test('a security finding beyond the Python audit limit and truncation alone both forbid repair', async t => {
  const { request } = await fixture(t)
  for (let i = 0; i < 129; i++) {
    await writeFile(join(request.source, 'broken-' + i + '.py'), 'def bad(:\n')
  }
  const incomplete = await runExtensionTrial(request)
  assert.equal(incomplete.audit.security, undefined)
  assert.equal(incomplete.audit.truncated, true)
  assert.equal(projectTrialDiagnostics(incomplete).selfRepair, 'stop')

  await writeFile(join(request.source, 'z-policy.py'), 'import os\nos.getenv("example")\n')
  const trial = await runExtensionTrial(request)
  assert.equal(trial.executed, false)
  assert.deepEqual(trial.error, { phase: 'audit', code: 'AUDIT_REQUIRED' })
  assert.equal(trial.audit.findings.length, 128)
  assert.ok(trial.audit.findings.every(finding => finding.rule === 'SYNTAX'))
  assert.equal(trial.audit.security, true)
  assert.equal(trial.audit.truncated, true)
  const projected = projectTrialDiagnostics(trial)
  assert.equal(projected.selfRepair, 'stop')
  assert.equal(projected.audit.security, true)
  assert.equal(projected.audit.truncated, true)
})

test('cancelling during Python audit kills the child and removes the stage before the trial settles', { timeout: 5000 }, async t => {
  const { request, temp } = await fixture(t)
  const controller = new AbortController()
  const spawn = ChildProcess.prototype.spawn
  let exitSignal
  let stopped = false
  t.mock.method(ChildProcess.prototype, 'spawn', function (options) {
    const result = spawn.call(this, options)
    if (options.args.some(arg => arg.endsWith('/host/audit.py'))) {
      stopped = this.kill('SIGSTOP')
      this.once('exit', (_, signal) => { exitSignal = signal })
      void setImmediate().then(() => controller.abort())
    }
    return result
  })

  const trial = await runExtensionTrial({ ...request, signal: controller.signal })
  assert.equal(stopped, true)
  assert.equal(trial.executed, false)
  assert.equal(trial.error.code, 'AbortError')
  assert.equal(exitSignal, 'SIGKILL')
  assert.deepEqual(await readdir(temp), [])
})

test('rejects invalid metadata, mismatched samples, unsafe files and absent or ambiguous callables before launch', async t => {
  const { entry, request } = await fixture(t)
  const { descriptor, source } = request
  async function denied(input, code) {
    const result = await runExtensionTrial(input)
    assert.equal(result.passed, false)
    assert.equal(result.executed, false)
    assert.equal(result.sandbox, undefined)
    assert.equal(result.error.code, code)
  }
  for (const change of [
    { kind: 'tool' }, { entrypoint: undefined }, { schema: {} }, { schema: { type: 'invalid' } },
    { contract: { output_schema: [] } }, { approval: {} }, { image_profile: 'gpu' },
    { trustDomain: 'local-authoring' }, { trialAuthorization: '0'.repeat(128) }, { snapshot_id: '1'.repeat(64) },
    { entrypoint: { ...descriptor.entrypoint, module: '../other' } },
    { entrypoint: { ...descriptor.entrypoint, module: 'missing' } },
  ]) await denied({ ...request, descriptor: { ...descriptor, ...change } }, 'INVALID_MANIFEST')
  await denied({ ...request, params: { delta: '2' } }, 'INVALID_MANIFEST')
  await denied({ ...request, inputs: { '../bad': 'x' } }, 'INVALID_MANIFEST')
  for (const body of ['def other(request): pass', 'def run(): pass', 'def run(:', 'async def run(r): pass',
    'def run(a): pass\ndef run(b): pass']) {
    await writeFile(entry, body)
    await denied(request, 'AUDIT_REQUIRED')
  }
  await writeFile(entry, script)
  const extra = join(source, 'extra')
  await symlink(entry, extra)
  await denied(request, 'INVALID_PAYLOAD')
  await rm(extra)
  execFileSync('mkfifo', [extra])
  await denied(request, 'INVALID_PAYLOAD')
  await rm(extra)
  for (const name of ['.env', 'private.pem', 'data']) {
    await writeFile(join(source, name), name === 'data' ? '-----BEGIN PRIVATE KEY-----' : 'test')
    await denied(request, 'INVALID_PAYLOAD')
    await rm(join(source, name))
  }
})

test('live offline cpu operator returns independently verified JSON, file digests and a bound receipt', async t => {
  const { entry, request } = await fixture(t)
  const trial = await trialPlugin(request)
  assert.equal(trial.passed, true, JSON.stringify(trial))
  assert.equal(trial.executed, true)
  assert.equal(trial.sandbox.backend, 'L1_BWRAP')
  assert.equal(trial.sandbox.network, 'none')
  assert.equal(trial.sandbox.exitCode, 0)
  assert.ok(trial.sandbox.durationMs > 0)
  assert.deepEqual(trial.audit, { passed: true, findings: [] })
  assert.equal(trial.readback.verified, true)
  assert.deepEqual(trial.readback.result, { value: { total: 42 }, files: ['total.txt'] })
  assert.deepEqual(trial.readback.outputs[1], { path: 'total.txt', size_bytes: 2, sha256: sha('42') })
  for (const field of ['manifest_sha256', 'trial_digest', 'request_sha256']) assert.match(trial[field], /^[\da-f]{64}$/)
  const { payload_sha256 } = await inspectExtensionPayload(request.source)
  assert.equal(verifyTrialReceipt(trial, request.descriptor, payload_sha256), true)
  assert.equal(verifyTrialReceipt(structuredClone(trial), request.descriptor, payload_sha256), false)
  assert.equal(verifyTrialReceipt(trial, { ...request.descriptor, version: '2' }, payload_sha256), false)
  await writeFile(entry, script + '# changed')
  assert.equal(verifyTrialReceipt(trial, request.descriptor, (await inspectExtensionPayload(request.source)).payload_sha256), false)
  trial.readback.result.value.total = 0
  assert.equal(verifyTrialReceipt(trial, request.descriptor, payload_sha256), false)
})

function beforeLaunch(t, temp, inspect) {
  const phases = channel('dsh.gis.coldstart')
  function observe(event) {
    if (event.phase !== 'input_snapshot') return
    // The task has admitted this signed copy and has yet to launch the worker.
    const root = join(temp, readdirSync(temp).find(name => name.startsWith('.stage-')))
    const snapshot = join(root, readdirSync(root).find(name => /^[a-f0-9]{64}$/.test(name)))
    inspect(root, snapshot)
  }
  phases.subscribe(observe)
  t.after(() => phases.unsubscribe(observe))
}

test('each live trial has its own private stage, signing identity and revocation log', async t => {
  const { request, temp } = await fixture(t)
  const stages = []
  beforeLaunch(t, temp, (root, snapshot) => {
    stages.push({
      mode: statSync(root).mode & 0o777,
      entries: readdirSync(snapshot).sort(),
      checkpoint: JSON.parse(readFileSync(snapshot + '.revocations.jsonl.checkpoint', 'utf8')),
      signature: JSON.parse(readFileSync(join(snapshot, 'signature.json'), 'utf8')),
      manifest: JSON.parse(readFileSync(join(snapshot, 'manifest.json'), 'utf8')),
    })
  })
  for (let i = 0; i < 2; i++) {
    const trial = await runExtensionTrial(request)
    assert.equal(trial.passed, true, JSON.stringify(trial))
    assert.deepEqual(await readdir(temp), [])
    assert.equal(stages[i].mode, 0o700)
    assert.deepEqual(stages[i].entries, ['manifest.json', 'payload', 'signature.json'])
    assert.equal(stages[i].checkpoint.schema, 'gis.plugin.checkpoint.v2')
    assert.equal(stages[i].manifest.descriptor.trustDomain, 'local-authoring')
    assert.equal(stages[i].manifest.descriptor.approval.approved_by, 'trial-only')
    assert.equal(stages[i].signature.manifest_sha256, trial.manifest_sha256)
  }
  assert.notEqual(stages[0].signature.key_fingerprint, stages[1].signature.key_fingerprint)
  assert.notEqual(stages[0].checkpoint.logId, stages[1].checkpoint.logId)
})

test('losing the trial revocation floor after staging prevents worker execution', async t => {
  const { request, temp } = await fixture(t)
  beforeLaunch(t, temp, (_, snapshot) => unlinkSync(snapshot + '.revocations.jsonl.floor'))
  const trial = await runExtensionTrial(request)
  assert.equal(trial.executed, false)
  assert.equal(trial.passed, false)
  assert.deepEqual(trial.error, { phase: 'sandbox', code: 'EXTENSION_REVOCATION_INVALID' })
})

test('live sci v9 codec reads a sample through the same protocol in offline OCI', async t => {
  const { request } = await fixture(t, `from pathlib import Path
import numpy as np

def decode(request):
    assert request['kind'] == 'codec'
    assert set(p.name for p in Path('/sys/class/net').iterdir()) == {'lo'}
    raw = Path(request['inputs']['sample.txt']).read_text()
    return {'value': {'total': int(np.sum([int(raw), request['params']['delta']]))}, 'files': []}
`)
  request.descriptor.kind = 'codec'
  request.descriptor.image_profile = 'sci'
  request.descriptor.entrypoint.callable = 'decode'
  const trial = await runExtensionTrial(request)
  assert.equal(trial.passed, true, JSON.stringify(trial))
  assert.equal(trial.executed, true)
  assert.equal(trial.sandbox.backend, 'L1_OCI')
  assert.equal(trial.sandbox.network, 'none')
  assert.equal(trial.sandbox.image, 'gis-oci-sci:v9')
  assert.equal(trial.sandbox.exitCode, 0)
  assert.deepEqual(trial.readback.result.value, { total: 42 })
  assert.deepEqual(trial.readback.outputs.map(f => f.path), ['result.json'])
})

test('live process failure and invalid or undeclared output never authorize signing', async t => {
  const { request, entry } = await fixture(t)
  for (const [body, phase] of [
    ['raise RuntimeError()', 'sandbox'],
    ['return {"value": {"total": "wrong"}, "files": []}', 'readback'],
    ['return {"value": {"total": 42}, "files": ["../other"]}', 'readback'],
    ['return {"value": {"total": 42}, "files": ["missing"]}', 'readback'],
    ['open("/output/extra", "w").write("a"); return {"value": {"total": 42}, "files": []}', 'readback'],
  ]) {
    await writeFile(entry, 'def run(request):\n    ' + body + '\n')
    const result = await runExtensionTrial(request)
    assert.equal(result.executed, true, JSON.stringify(result))
    assert.equal(result.passed, false)
    assert.equal(result.error.phase, phase)
    assert.equal(result.sandbox.exitCode, phase === 'readback' ? 0 : null)
    assert.equal(verifyTrialReceipt(result, request.descriptor, result.payload_sha256), false)
  }
})

test('survey text decode uses the staged source, verifies output bytes and binds selectors to the proof', async t => {
  const { root, entry, request } = await fixture(t, `from pathlib import Path

def decode(request):
    spec = request['decode']
    assert spec['format'] == 'survey' and spec['crs'] == 'EPSG:3857'
    assert request['inputs'] == {'source': spec['input_path']} == {'source': '/input/source.txt'}
    assert spec['max_chunks'] > 0 and spec['max_decompressed_bytes'] == 4096
    point, x, y = Path(spec['input_path']).read_text().split(',')
    Path(request['output_dir'], 'point.csv').write_text(f'{point},{x},{y}')
    return {'value': {'total': int(x) + int(y)}, 'files': ['point.csv']}
`)
  request.descriptor.kind = 'codec'
  request.descriptor.entrypoint.callable = 'decode'
  request.descriptor.capability_tags = ['survey']
  request.inputs = { 'survey.txt': 'P1,25,17' }
  request.decode = { format: 'survey', crs: 'EPSG:3857', max_decompressed_bytes: 4096 }
  const trial = await runExtensionTrial(request)
  assert.equal(trial.passed, true, JSON.stringify(trial))
  assert.equal(trial.sandbox.network, 'none')
  assert.deepEqual(trial.readback.result, { value: { total: 42 }, files: ['point.csv'] })
  assert.equal(trial.readback.outputs[0].sha256, sha('P1,25,17'))
  const { payload_sha256 } = await inspectExtensionPayload(request.source)
  assert.ok(verifyTrialReceipt(trial, request.descriptor, payload_sha256))
  const { snapshot, publicKey } = await confirmAndMountExtension({
    source: request.source, descriptor: request.descriptor, trial, approval: { confirmed: true, approvedBy: 'reviewer' },
    storeRoot: join(root, 'reviewed'), keyDirectory: join(root, 'signer'),
  })
  await chmod(snapshot.snapshotDirectory, 0o700)
  await chmod(snapshot.payloadDirectory, 0o700)
  await chmod(join(snapshot.payloadDirectory, 'sample'), 0o700)
  const signed = await verifyExtensionSnapshot(snapshot.snapshotDirectory, publicKey.pem)
  assert.equal(signed.descriptor.approval.review_digest, trial.trial_digest)
  const changed = await runExtensionTrial({ ...request, decode: { ...request.decode, max_chunks: 2 } })
  assert.ok(changed.passed)
  assert.notEqual(trial.request_sha256, changed.request_sha256)
  for (const patch of [{ input_path: '/etc/passwd' }, { format: 'unknown' }, { max_decompressed_bytes: 2 ** 30 }]) {
    const denied = await runExtensionTrial({ ...request, decode: { ...request.decode, ...patch } })
    assert.equal(denied.executed, false)
    assert.equal(denied.error.code, 'INVALID_MANIFEST')
  }
  for (const [code, phase] of [
    ['import socket\ndef decode(r): pass', 'audit'],
    ['def decode(r): return {"value":{"total":"bad"},"files":[]}', 'readback'],
  ]) {
    await writeFile(entry, code)
    const denied = await runExtensionTrial(request)
    assert.equal(denied.error.phase, phase)
    assert.equal(verifyTrialReceipt(denied, request.descriptor, denied.payload_sha256), false)
  }
})
