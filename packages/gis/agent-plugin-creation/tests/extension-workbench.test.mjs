/** Keyless Loader composition with the real approval waterfall and offline workers. */
import assert from 'node:assert/strict'
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { rmdirSync } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { installDiscoveryTool } from '../../agent-tool-discovery/src/model.ts'
import { boot } from '../../../boot/app-boot/lib/index.js'
import { initializeDevExtensionStorage } from '../../launcher-core/src/dev-extensions.ts'
import { ExtensionSnapshotStore, RevocationStore, confirmAndMountExtension, runExtensionTrial } from '../src/index.ts'
import { ReleaseError, sha } from '../src/integrity.ts'

const author = 'gis_extension_author'
const manage = 'gis_extension_manage'
const operator = 'gis_extension_run_operator'
const id = 'survey-tally'
const sample = {
  extension_id: id, version: '1', candidate: {
    kind: 'operator', capability_tags: ['survey-tally'], image_profile: 'cpu',
    entrypoint: { runtime: 'python', module: 'task', callable: 'run' },
    schema: { type: 'object', additionalProperties: false }, params: {},
    files: [{ name: 'task.py', text: 'def run(request):\n    return {"value": {"total": 42}, "files": []}\n' }],
  },
}

async function clean(path) {
  if ((await lstat(path)).isDirectory()) {
    await chmod(path, 0o700)
    for (const name of await readdir(path)) await clean(join(path, name))
  }
  await rm(path, { recursive: true })
}

async function fixture(t, { authoring = true, config = {}, storage = x => x } = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'extension-workbench-'))
  t.after(() => clean(root))
  const cwd = join(root, 'workspace')
  await mkdir(cwd)
  const dev = initializeDevExtensionStorage(root, ['gis-pack-geoai-dev'], true)
  const profile = join(root, 'cordis.yml')
  const modules = ['core/session', 'core/system-prompt', 'core/tools', 'core/tool-executor-native',
    'session/session-projection', 'core/agent', 'sandbox/sandbox-policy', 'boot/plugin-manager']
  const rows = modules.map(path => ({
    id: path.split('/').at(-1), name: new URL('../../../' + path + '/lib/index.js', import.meta.url).href, required: true,
    ...(path === 'sandbox/sandbox-policy' && { config: { mode: 'workspace-write' } }),
  }))
  const entry = (id, file, config) => ({ id, name: new URL(file, import.meta.url).href, required: true, config })
  await writeFile(profile, JSON.stringify([...rows,
    entry('user-approval', import.meta.resolve('@deepseek-ai/dsh-user-approval/src/index.ts'), {}),
    entry('policy', '../../../preset/gis-workbench-policy/src/index.ts', { workspaceRoot: cwd, authoring }),
    entry('author', '../src/index.ts', { devExtensions: storage(dev), ...config }),
    entry('gis-plugin-catalog', '../../plugin-catalog/src/index.ts', {}),
    entry('gis-agent-tool-discovery', '../../agent-tool-discovery/src/index.ts', { labels: [] }),
    entry('gis-plugin-activation', '../../plugin-activation/src/index.ts', {
      schemaVersion: 1, revision: 'dev', extensions: dev.extensions,
      entries: [{ id: 'gis-plugin-activation', binding: null, requires: [], optional: [], readiness: 'not-required' }],
    }),
  ]))
  const previous = process.env.GIS_RESOURCE_BROKER_DB
  process.env.GIS_RESOURCE_BROKER_DB = join(root, 'broker.sqlite')
  t.after(() => {
    if (previous === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
    else process.env.GIS_RESOURCE_BROKER_DB = previous
  })
  const ctx = await boot('extension-workbench', profile, [], context => {
    context.provide('profileContext', { name: 'extension-workbench', dir: root, cwd, home: root, startedBundles: [], overlays: [] })
  })
  t.after(() => ctx.fiber.dispose())
  await setImmediate()
  let calls = 0
  function start(sessionId) {
    const session = ctx.sessions.create(sessionId, { meta: { cwd } })
    const agent = { id: session.id, session, ctx }
    const leave = ctx.agents.enter(agent)
    t.after(leave)
    session.append('turn/start', { turn: 1 })
    return agent
  }
  const agent = start('first')
  const approvals = []
  const answers = { decide: () => 'allowed-once' }
  ctx.on('approval/request', async request => {
    approvals.push(request)
    return answers.decide(request)
  })
  const invoke = (name, args, overrides = {}) => ctx.tools.get(name).execute(args, {
    agent, callId: 'call-' + ++calls, signal: t.signal, ...overrides,
  })
  const change = (action, pin, fields = {}, overrides) => invoke(manage, {
    extension_id: id, action, ...(pin && { expectedSnapshotId: pin }), ...fields,
  }, overrides)
  const store = new ExtensionSnapshotStore(dev.extensions.storeRoot, await readFile(dev.extensions.publicKeyPath, 'utf8'))
  const stages = async () => (await readdir(dev.root)).filter(name => name.startsWith('.stage-'))
  return { ctx, agent, start, approvals, answers, invoke, change, store, dev, stages, cwd }
}

function accepted(result) {
  assert.equal(result.receiptVersion, 'gis.receipt.v2')
  assert.equal(result.success, true, JSON.stringify(result.readback))
  return result.readback
}

test('developer Host signs a trial for Session two and guards management through revocation', async t => {
  const f = await fixture(t)
  const { ctx, agent, approvals, start, invoke, change, store, dev } = f
  const { results } = await ctx.tools.execute({ agent, signal: t.signal, calls: [
    { id: 'first-call', type: 'tool-call', name: author, arguments: JSON.stringify(sample) },
  ] })
  const result = results[0].result
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.deepEqual(JSON.parse(result.content[0].text), result.value)
  const first = accepted(result.value)
  assert.equal(first.publication, 'published')
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].toolName, author)
  assert.match(approvals[0].reason, /candidateDigest.*descriptor_sha256.*payload_sha256.*keyFingerprint.*binding/)
  assert.doesNotMatch(JSON.stringify([first, approvals[0].reason]), /trial_digest|approvedBy|local-uid|ed25519|readback|task\.py/)
  const { manifest } = await store.resolveActive(id)
  assert.equal(manifest.descriptor.approval.approved_by, 'local-uid:' + process.getuid())
  assert.equal(manifest.descriptor.approval.approval_note, JSON.parse(approvals[0].reason.slice(approvals[0].reason.indexOf('{'))).binding)
  assert.equal(manifest.descriptor.approval.payload_sha256, manifest.payload_sha256)
  assert.deepEqual(await f.stages(), [])
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const second = start('second')
  installDiscoveryTool(ctx, 'gis-core', async () => ({}))
  const toolSet = await ctx.tools.resolve({ agent: second, signal: t.signal, modelSelection: { provider: 'offline', model: 'fixture' } })
  t.after(() => toolSet.dispose())
  const inventory = await invoke('gis_discover_capabilities', {}, { agent: second, toolSet })
  assert.equal(inventory.approvedExtensions.status, 'verified')
  const [discovered] = inventory.approvedExtensions.items
  assert.equal(discovered.id, id)
  assert.doesNotMatch(JSON.stringify(inventory), /approved_by|local-uid|approval_note/)
  const pin = discovered.snapshot_id
  assert.equal(pin, first.snapshot_id)
  const execute = () => invoke(operator, { extension_id: id, snapshot_id: pin, expected_manifest_sha256: discovered.manifest_sha256,
    params: {} }, { agent: second })
  assert.deepEqual((await execute()).value, { total: 42 })
  const status = () => change('status', null, {}, { agent: second })
  assert.equal(accepted(await status()).revoked, false)
  assert.equal(approvals.length, 1)
  for (const enabled of [false, true]) {
    assert.equal(accepted(await change('setEnabled', pin, { enabled }, { agent: second })).enabled, enabled)
    if (!enabled) await assert.rejects(execute(), { code: 'EXTENSION_NOT_ACTIVE' })
  }
  const update = accepted(await invoke(author, { ...sample, version: '2' }, { agent: second }))
  assert.deepEqual(update.previous_snapshot_ids, [pin])
  assert.equal(accepted(await change('rollback', update.snapshot_id, {}, { agent: second })).snapshot_id, pin)
  assert.equal(accepted(await change('revoke', pin, {}, { agent: second })).revoked, true)
  assert.equal(accepted(await status()).revoked, true)
  await assert.rejects(execute(), { code: 'EXTENSION_REVOKED' })
  assert.equal(approvals.length, 6)
  assert.equal(new Set(approvals.map(x => x.reason)).size, 6)
  assert.ok(approvals.every(x => !x.reason.includes(dev.root)))
})

test('codecs and both Processing artifact types pass offline review with Host-pinned inputs', async t => {
  const f = await fixture(t)
  const codec = { ...sample.candidate, kind: 'codec', input: { name: 'example.txt', text: '42' },
    decode: { format: 'survey-tally' }, files: [{ name: 'task.py', text: `from pathlib import Path

def run(request):
    assert request['decode']['input_path'] == request['inputs']['source']
    return {'value': {'total': int(Path(request['inputs']['source']).read_text())}, 'files': []}
` }] }
  const installed = accepted(await f.invoke(author, { ...sample, candidate: codec }))
  assert.equal((await f.ctx.gisPluginActivation.listApprovedExtensions({ kind: 'codec' }))[0].snapshot_id, installed.snapshot_id)
  const env = { GIS_SANDBOX_MODE: 'L1_OCI', GIS_QGIS_PROCESSING_SHA256: sha(await readFile('/usr/bin/qgis_process')) }
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  await copyFile(new URL('../../../../snapshots/sdk/gis-vector-overlay/workspace/a.gpkg', import.meta.url), join(f.cwd, 'a.gpkg'))
  for (const kind of ['script', 'model']) {
    const base = new URL('../../../../lib/qgis/parcel-' + kind + '/', import.meta.url)
    const { extension_id, contract } = JSON.parse(await readFile(new URL('descriptor.json', base)))
    const artifact = { name: contract.artifact, text: await readFile(new URL('payload/' + contract.artifact, base), 'utf8') }
    const processing = { kind: contract.kind, artifact, params: kind === 'script' ? { DISTANCE: 10 } : {} }
    const candidate = { kind: 'qgis', input: { path: 'a.gpkg', layer: 'features' }, processing }
    const published = accepted(await f.invoke(author, { extension_id, version: '1', candidate }))
    const { manifest } = await f.store.resolveActive(extension_id)
    assert.equal(published.snapshot_id, manifest.descriptor.snapshot_id)
    assert.deepEqual(manifest.descriptor.contract, contract)
    assert.equal(manifest.files.length, 2)
  }
  assert.equal(f.approvals.length, 3)
  assert.deepEqual(await f.stages(), [])
})

test('missing or malformed Host grant and ordinary workbenches never register developer tools', async t => {
  for (const options of [{ storage: () => undefined }, { storage: dev => ({ ...dev, revocationPath: dev.root }) },
    { authoring: false }]) {
    const { ctx } = await fixture(t, options)
    assert.equal(ctx.tools.get(author), undefined)
    assert.equal(ctx.tools.get(manage), undefined)
  }
})

test('model authority, unsafe payload and workspace paths, and forged Agents cannot reach approval', async t => {
  const { invoke, start, agent, approvals, stages } = await fixture(t)
  for (const field of ['approvedBy', 'keyDirectory', 'storeRoot', 'source', 'trial', 'recheck']) {
    assert.equal((await invoke(author, { ...sample, [field]: 'unauthorized' }, { agent: start(field) })).readback.code, 'INVALID_MANIFEST')
  }
  const candidate = { ...sample.candidate, files: [{ name: '../task.py', text: 'denied' }] }
  assert.equal((await invoke(author, { ...sample, candidate })).readback.code, 'INVALID_MANIFEST')
  const qgis = { kind: 'qgis', input: { path: '../secret.gpkg', layer: 'test' }, processing: {
    kind: 'qgis_model', artifact: { name: 'sample.model3', text: 'denied' }, params: {},
  } }
  assert.equal((await invoke(author, { ...sample, candidate: qgis }, { agent: start('qgis') })).readback.code, 'INVALID_MANIFEST')
  assert.equal((await invoke(author, sample, { agent: { ...agent } })).readback.code, 'APPROVAL_REQUIRED')
  assert.equal(approvals.length, 0)
  assert.deepEqual(await stages(), [])
})

test('an invalid candidate path exhausts the current turn before Host storage is opened', async t => {
  const { invoke, dev, agent } = await fixture(t)
  const candidate = { ...sample.candidate, files: [{ name: '../task.py', text: 'denied' }] }
  const invalid = await invoke(author, { ...sample, candidate })
  assert.equal(invalid.success, false)
  assert.deepEqual(invalid.readback, { code: 'INVALID_MANIFEST', selfRepair: 'stop', accepted: false })

  await rename(dev.keyDirectory, join(dev.root, 'unavailable-keys'))
  assert.equal((await invoke(author, sample)).readback.code, 'REPAIR_EXHAUSTED')
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  agent.session.append('turn/start', { turn: 2 })
  assert.equal((await invoke(author, sample)).readback.code, 'HOST_UNAVAILABLE')
})

test('one repair per extension and turn, with terminal security findings and sanitized diagnostics', async t => {
  const { invoke, agent, approvals, stages } = await fixture(t)
  const attempt = text => invoke(author, { ...sample, candidate: { ...sample.candidate, files: [{ name: 'task.py', text }] } })
  const first = (await attempt('def run(:')).readback
  assert.equal(first.selfRepair, 'once')
  assert.equal(first.audit.findings[0].rule, 'SYNTAX')
  assert.equal((await attempt('def run(:')).readback.selfRepair, 'stop')
  assert.equal((await invoke(author, sample)).readback.code, 'REPAIR_EXHAUSTED')
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  agent.session.append('turn/start', { turn: 2 })
  const security = (await attempt('import socket\n' + sample.candidate.files[0].text)).readback
  assert.equal(security.selfRepair, 'stop')
  assert.equal(security.audit.findings[0].rule, 'NETWORK')
  assert.doesNotMatch(JSON.stringify(security), /socket|trial_digest|manifest_sha256/)
  assert.equal((await invoke(author, sample)).readback.code, 'REPAIR_EXHAUSTED')
  assert.equal(approvals.length, 0)
  assert.deepEqual(await stages(), [])
})

test('never refuses signing without prompting and includes guidance in the rendered receipt', async t => {
  const { ctx, agent, approvals, stages, store } = await fixture(t)
  agent.session.append('approval/policy', { policy: 'never' })
  const { results } = await ctx.tools.execute({ agent, signal: t.signal, calls: [
    { id: 'blocked', type: 'tool-call', name: author, arguments: JSON.stringify(sample) },
  ] })
  const result = results[0].result
  const { success, readback } = JSON.parse(result.content[0].text)
  assert.equal(success, false)
  assert.equal(readback.code, 'APPROVAL_REJECTED')
  assert.equal(readback.selfRepair, 'stop')
  assert.equal(readback.denial.reason, 'policy-never')
  assert.match(readback.denial.guidance.zh, /停止重试.*workspace-write \/ ask/u)
  assert.match(readback.denial.guidance.en, /Stop retrying.*workspace-write \/ ask/u)
  assert.equal(approvals.length, 0)
  assert.deepEqual((await store.readActive()).extensions, {})
  assert.deepEqual(await stages(), [])
})

for (const outcome of ['reject', 'cancel', 'dispose', 'timeout', 'turn drift']) {
  test('withdraws approval and removes the private candidate on ' + outcome, async t => {
    const { answers, approvals, ctx, invoke, stages, store, agent } = await fixture(t, { config: { authoringTimeoutMs: 98989 } })
    const controller = new AbortController()
    const deadline = new AbortController()
    const timeout = AbortSignal.timeout
    t.mock.method(AbortSignal, 'timeout', ms => ms === 98989 ? deadline.signal : timeout(ms))
    const asked = Promise.withResolvers()
    const answer = Promise.withResolvers()
    answers.decide = request => { asked.resolve(request); return answer.promise }
    const overrides = { callId: 'single', signal: controller.signal }
    const result = invoke(author, sample, overrides)
    const request = await Promise.race([asked.promise, result.then(value => assert.fail(JSON.stringify(value)))])
    assert.equal((await stages()).length, 1)
    assert.equal((await invoke(author, sample)).readback.code, 'ACTIVE_BUSY')
    assert.equal((await invoke(author, sample, overrides)).readback.code, 'REPLAY')
    if (outcome === 'reject') answer.resolve('rejected')
    if (outcome === 'cancel') controller.abort()
    if (outcome === 'timeout') deadline.abort(new DOMException('deadline', 'TimeoutError'))
    if (outcome === 'dispose') {
      const provider = [...ctx.loader.entries()].find(entry => entry.options.id === 'author')
      await provider.fiber.dispose()
      await setImmediate()
      assert.equal(ctx.tools.get(author), undefined)
    }
    if (outcome === 'turn drift') {
      agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      agent.session.append('turn/start', { turn: 2 })
      answer.resolve('allowed-once')
    }
    const refused = await result
    assert.equal(refused.success, false)
    assert.equal(refused.readback.denial, undefined)
    assert.equal(refused.readback.code, { reject: 'APPROVAL_REJECTED', cancel: 'CANCELLED',
      dispose: 'CANCELLED', timeout: 'TIMEOUT', 'turn drift': 'APPROVAL_REQUIRED' }[outcome])
    if (!['reject', 'turn drift'].includes(outcome)) assert.equal(request.signal.aborted, true)
    answer.resolve('allowed-once')
    await setImmediate()
    assert.equal(approvals.length, 1)
    assert.deepEqual((await store.readActive()).extensions, {})
    assert.deepEqual(await stages(), [])
  })
}

test('a live proof authorizes a single publication, even with concurrent grant replay', async t => {
  const { dev, cwd } = await fixture(t)
  const { files, params, ...metadata } = sample.candidate
  const descriptor = { ...metadata, extension_id: id, version: '1', contract: {}, created_at: new Date().toISOString() }
  await writeFile(join(cwd, files[0].name), files[0].text)
  const trial = await runExtensionTrial({ source: cwd, descriptor, params })
  assert.equal(trial.passed, true)
  let checks = 0
  const confirm = () => confirmAndMountExtension({
    source: cwd, descriptor, trial, approval: { confirmed: true, approvedBy: 'test-reviewer' },
    keyDirectory: dev.keyDirectory, storeRoot: dev.extensions.storeRoot, recheck() { checks++ },
  })
  const results = await Promise.allSettled([confirm(), confirm()])
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1)
  assert.equal(results.find(item => item.status === 'rejected').reason.code, 'AUDIT_REQUIRED')
  assert.equal(checks, 3)
})

for (const phase of ['sign', 'publish', 'switch']) {
  test('Host rechecks before ' + phase + ' and distinguishes a published inactive snapshot', async t => {
    const { ctx, invoke, stages, dev, store } = await fixture(t)
    const prototype = ExtensionSnapshotStore.prototype
    const original = prototype.publishSnapshot
    let checks = 0
    t.mock.method(prototype, 'publishSnapshot', function (input, source, keys, recheck) {
      return original.call(this, input, source, keys, async () => {
        checks++
        if (phase === 'sign') {
          await chmod(join(source, 'task.py'), 0o600)
          await writeFile(join(source, 'task.py'), '# changed after audit')
        }
        if (phase === 'publish' && checks === 2) {
          const other = await mkdtemp(join(await realpath(tmpdir()), 'replacement-key-'))
          t.after(() => clean(other))
          const replacement = initializeDevExtensionStorage(other, ['gis-pack-geoai-dev'], true)
          await copyFile(replacement.extensions.publicKeyPath, dev.extensions.publicKeyPath)
        }
        await recheck()
      })
    })
    if (phase === 'switch') {
      const replace = prototype.activate
      t.mock.method(prototype, 'activate', function (id, snapshot, enabled, recheck, expected) {
        return replace.call(this, id, snapshot, enabled, async () => {
          ctx.sandboxPolicy.defaultMode = 'read-only'
          await recheck()
        }, expected)
      })
    }
    const result = await invoke(author, sample)
    assert.equal(result.success, false)
    assert.equal(result.readback.code, { sign: 'AUDIT_REQUIRED', publish: 'KEY_INVALID', switch: 'APPROVAL_REQUIRED' }[phase])
    assert.equal(checks, phase === 'sign' ? 1 : 2)
    assert.deepEqual((await store.readActive()).extensions, {})
    const files = await readdir(join(dev.extensions.storeRoot, 'snapshots'))
    if (phase === 'switch') {
      assert.equal(result.readback.publication, 'inactive')
      assert.deepEqual(files, [result.readback.snapshot_id])
    } else assert.deepEqual(files, [])
    assert.deepEqual(await stages(), [])
  })
}

test('each mutation refuses drift after approval inside the active writer lock', async t => {
  const { change, invoke, store, dev, approvals } = await fixture(t)
  const first = accepted(await invoke(author, sample)).snapshot_id
  const second = accepted(await invoke(author, { ...sample, version: '2' })).snapshot_id
  const prototype = ExtensionSnapshotStore.prototype
  const read = prototype.readActive
  let lockedReads = 0
  t.mock.method(prototype, 'readActive', async function () {
    const state = await read.call(this)
    if (this !== store && await lstat(join(dev.extensions.storeRoot, '.active.lock')).catch(() => null)) {
      lockedReads++
    }
    return state
  })
  for (const [action, extra] of [['setEnabled', { enabled: false }], ['rollback', {}], ['revoke', {}]]) {
    const mutate = prototype[action]
    t.mock.method(prototype, action, async function (...args) {
      await store.activate(id, first)
      return mutate.apply(this, args)
    })
    const denied = await change(action, second, extra)
    assert.equal(denied.readback.code, 'INVALID_ACTIVE')
    assert.equal((await store.resolveActive(id)).manifest.descriptor.snapshot_id, first)
    await store.activate(id, second)
  }
  assert.equal(lockedReads, 3)
  assert.equal(approvals.length, 5)
  assert.equal(store.refreshRevocations().sequence, 0)
})

test('candidate cleanup failure preserves an unknown publication and its snapshot pin', async t => {
  const { dev, invoke, store, stages } = await fixture(t)
  const activate = ExtensionSnapshotStore.prototype.activate
  t.mock.method(ExtensionSnapshotStore.prototype, 'activate', async function (...args) {
    await activate.apply(this, args)
    const [name] = await stages()
    const stage = join(dev.root, name)
    await rename(stage, stage + '.saved')
    await writeFile(stage, 'stage cannot be read as a directory')
    throw new ReleaseError('PUBLICATION_UNKNOWN')
  })

  const result = await invoke(author, sample)
  assert.equal(result.success, false)
  const { snapshot_id } = (await store.readActive()).extensions[id]
  assert.deepEqual(result.readback, {
    code: 'PUBLICATION_UNKNOWN', selfRepair: 'stop', publication: 'PUBLICATION_UNKNOWN', cleanupFailed: true, snapshot_id, accepted: false,
  })
  assert.equal((await invoke(author, sample)).readback.code, 'REPAIR_EXHAUSTED')
})

test('revoke appends under lock and a lost lock reports unknown outcome without replaying the append', async t => {
  const { change, invoke, dev } = await fixture(t)
  const first = accepted(await invoke(author, sample)).snapshot_id
  const revoke = RevocationStore.prototype.revoke
  t.mock.method(RevocationStore.prototype, 'revoke', function (...args) {
    const result = revoke.apply(this, args)
    rmdirSync(join(dev.extensions.storeRoot, '.active.lock'))
    return result
  })
  const result = await change('revoke', first, {}, { callId: 'one-revocation' })
  assert.equal(result.success, false)
  assert.equal(result.readback.publication, 'PUBLICATION_UNKNOWN')
  assert.equal((await change('revoke', first, {}, { callId: 'one-revocation' })).readback.code, 'REPLAY')
  assert.equal(accepted(await change('status')).revoked, true)
  assert.equal(RevocationStore.prototype.revoke.mock.callCount(), 1)
})

test('an external payload ban while awaiting approval prevents signing and consumes the repair budget', async t => {
  const { dev, answers, invoke, stages, store } = await fixture(t)
  const authority = createPrivateKey(await readFile(join(dev.keyDirectory, 'ed25519-private.pem')))
  answers.decide = ({ reason }) => {
    const { payload_sha256 } = JSON.parse(reason.slice(reason.indexOf('{')))
    RevocationStore.open(dev.revocationPath, createPublicKey(authority)).revoke({ by: 'pluginDigest', value: payload_sha256 }, authority)
    return 'allowed-once'
  }
  const denied = await invoke(author, sample)
  assert.equal(denied.readback.code, 'REVOKED')
  assert.equal(denied.readback.selfRepair, 'stop')
  assert.equal((await invoke(author, { ...sample, extension_id: 'same-payload' })).readback.code, 'REPAIR_EXHAUSTED')
  assert.deepEqual((await store.readActive()).extensions, {})
  assert.deepEqual(await stages(), [])
})

test('a corrected trial can consume the repair once and show only a receipt to the model', async t => {
  const { invoke, approvals } = await fixture(t)
  const broken = { ...sample.candidate, files: [{ name: 'task.py', text: 'def run(request):\n    raise ValueError()\n' }] }
  const failure = (await invoke(author, { ...sample, candidate: broken })).readback
  assert.equal(failure.error.phase, 'sandbox')
  assert.equal(failure.selfRepair, 'once')
  assert.equal(approvals.length, 0)
  assert.equal(accepted(await invoke(author, sample)).publication, 'published')
  assert.equal(approvals.length, 1)
  assert.equal((await invoke(author, sample)).readback.code, 'REPAIR_EXHAUSTED')
})
