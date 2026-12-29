/** Offline onboarding, policy lifetime and billable probes through the real launcher listener. */
import assert from 'node:assert/strict'
import childProcess, { spawnSync } from 'node:child_process'
import crypto, { createHash } from 'node:crypto'
import fs, { chmodSync, existsSync, linkSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync,
  writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { load } from 'js-yaml'
import { offlinePricing, resolveModelRate, testLauncher, trustedPython } from '../src/index.ts'
import { reservation } from '../src/ledger.ts'
import { prepare } from '../src/packs.ts'
import { installed } from './release-fixture.mjs'

const key = 'fixture-private-credential'
const rate = { context: 100, input: 1, output: 2 }
const policy = { rates: { flash: rate }, budgetCap: 500 }
const probe = { action: 'probe', model: 'flash', live: true }

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'gis-onboarding-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const calls = []
  const provider = {
    credential: async () => key,
    async transport(body, secret) {
      calls.push(JSON.parse(body))
      assert.ok(secret === key)
      const reply = { type: 'message', content: 'private-response', usage: { input_tokens: 3, output_tokens: 1 } }
      return Object.assign(Readable.from([JSON.stringify(reply)]), { statusCode: 200, complete: true })
    },
  }
  return { root, provider, calls, path: join(root, 'policy.json'), host: join(root, 'host') }
}

test('offline pricing declares versioned USD tariffs for the current DeepSeek models', () => {
  assert.deepEqual(offlinePricing, { schemaVersion: 1, version: 1, currency: 'USD', rates: {
    'deepseek-flash': { context: 1_048_576, input: 140, output: 280 },
    'deepseek-v4-pro': { context: 1_048_576, input: 1_740, output: 3_480 },
  } })
  assert.equal(resolveModelRate('deepseek-flash'), offlinePricing.rates['deepseek-flash'])
  assert.equal(resolveModelRate('deepseek-v4-pro'), offlinePricing.rates['deepseek-v4-pro'])
  assert.throws(() => resolveModelRate('deepseek-future'), { code: 'CONFIGURE_TARIFF' })
  assert.throws(() => resolveModelRate('constructor'), { code: 'CONFIGURE_TARIFF' })
  assert.throws(() => resolveModelRate('DeepSeek Flash', rate), { code: 'INVALID_MODEL' })
  assert.deepEqual(resolveModelRate('deepseek-future', rate), rate)
  assert.deepEqual(resolveModelRate('deepseek-flash', rate), rate)
  assert.equal(resolveModelRate('deepseek-flash').input, 140)
  for (const override of [null, {}, { input: 1 }, { ...rate, output: 0 }, { ...rate, input: 1.5 },
    { ...rate, context: Number.MAX_SAFE_INTEGER }]) {
    assert.throws(() => resolveModelRate('deepseek-flash', override), { code: override === null ? 'INVALID_OBJECT' : 'INVALID_UNITS' })
  }
})

for (const [label, model, override] of [
  ['offline estimate', 'deepseek-flash', undefined],
  ['known model override', 'deepseek-v4-pro', { context: 100, input: 7, output: 3 }],
  ['explicit unknown model rates', 'deepseek-future', rate],
]) {
  test(label + ' controls proxy reservation and settlement after first-run setup', async t => {
    const { root, provider, path, calls } = setup(t)
    const app = await testLauncher(root, false, provider)
    try {
      const snapshot = await app.dispatch({ action: 'list' })
      assert.deepEqual(snapshot.usage.offlinePricing, offlinePricing)
      await assert.rejects(app.probe(model), { code: 'CONFIGURE_TARIFF' })
      const chosen = override ?? snapshot.usage.offlinePricing.rates[model]
      const budgetCap = chosen.context * Math.max(chosen.input, chosen.output)
      assert.equal(reservation(chosen), budgetCap)
      const rates = { [model]: chosen }
      await app.dispatch({ action: 'configure', policy: { rates, budgetCap } })
      assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).rates, rates)
      assert.deepEqual(await app.probe(model, true), { credential: true, rate: true, connected: true })
      assert.equal((await app.dispatch({ action: 'usage' })).committed, 3 * chosen.input + chosen.output)
      await assert.rejects(app.probe(model, true), { code: 'BUDGET' })
      assert.equal(calls.length, 1)
      assert.equal((await app.dispatch({ action: 'usage' })).pending, 0)
    } finally { await app.close() }
  })
}

test('first-run policy applies bounded probe and startup timeouts and persists the defaults', async t => {
  for (const overrides of [{}, { probeTimeoutMs: 1000, startupTimeoutMs: 600000 }]) {
    const { root, provider, path } = setup(t)
    const app = await testLauncher(root, false, provider)
    try {
      for (const field of ['probeTimeoutMs', 'startupTimeoutMs']) {
        for (const value of [999, 600001, 1500.5, '30000', null]) {
          await assert.rejects(app.dispatch({ action: 'configure', policy: { ...policy, [field]: value } }),
            { code: 'INVALID_TIMEOUT' })
        }
      }
      assert.equal(existsSync(path), false)
      await app.dispatch({ action: 'configure', policy: { ...policy, ...overrides } })
      const saved = JSON.parse(readFileSync(path, 'utf8'))
      assert.equal(saved.publicDatasetDownloadPolicy, 'bounded-auto')
      assert.equal(saved.probeTimeoutMs, overrides.probeTimeoutMs ?? 30000)
      assert.equal(saved.startupTimeoutMs, overrides.startupTimeoutMs ?? 60000)
      const timeout = t.mock.method(AbortSignal, 'timeout')
      try {
        await app.dispatch(probe)
        assert.ok(timeout.mock.calls.some(call => call.arguments[0] === saved.probeTimeoutMs))
      } finally { timeout.mock.restore() }
    } finally { await app.close() }
    writeFileSync(path, JSON.stringify({ ...policy, startupTimeoutMs: -1 }))
    await assert.rejects(testLauncher(root, false, provider), { code: 'INVALID_TIMEOUT' })
  }
})

test('get-policy returns defaults and a content revision before setup and for an older policy', async t => {
  const { root, provider, path } = setup(t)
  const app = await testLauncher(root, false, provider)
  t.after(() => app.close())
  const get = () => app.dispatch({ action: 'get-policy' })
  const defaults = { probeTimeoutMs: 30_000, startupTimeoutMs: 60_000, concurrency: 4, minBytes: 2 ** 30,
    publicDatasetDownloadPolicy: 'bounded-auto' }
  const first = await get()
  assert.deepEqual(first, { revision: createHash('sha256').digest('hex'), policy: { ...defaults, rates: {}, budgetCap: null } })
  assert.deepEqual(await get(), first)
  await assert.rejects(app.dispatch({ action: 'update-policy', expectedRevision: first.revision, policy: { concurrency: 1 } }),
    { code: 'POLICY_NOT_CONFIGURED' })
  assert.equal(existsSync(path), false)

  const legacy = JSON.stringify(policy, null, 2) + '\n'
  writeFileSync(path, legacy, { mode: 0o600 })
  if (process.platform !== 'win32') chmodSync(path, 0o644)
  assert.deepEqual(await get(), {
    revision: createHash('sha256').update(legacy).digest('hex'), policy: { ...defaults, ...policy },
  })
  if (process.platform !== 'win32') {
    assert.equal(statSync(path).mode & 0o777, 0o600)
    chmodSync(path, 0o666)
    await assert.rejects(get(), { code: 'INVALID_POLICY' })
    assert.equal(statSync(path).mode & 0o777, 0o666)
  }
})

test('invalid public dataset download policy is rejected on setup, update and reload', async t => {
  const { root, provider, path } = setup(t)
  const app = await testLauncher(root, false, provider)
  const values = ['auto', null, true]
  const refusal = { code: 'INVALID_PUBLIC_DATASET_DOWNLOAD_POLICY' }
  try {
    for (const value of values) {
      await assert.rejects(app.dispatch({ action: 'configure', policy: { ...policy, publicDatasetDownloadPolicy: value } }), refusal)
      assert.equal(existsSync(path), false)
    }
    await app.dispatch({ action: 'configure', policy: { ...policy, publicDatasetDownloadPolicy: 'ask' } })
    const saved = readFileSync(path, 'utf8')
    const { revision } = await app.dispatch({ action: 'get-policy' })
    for (const value of values) {
      await assert.rejects(app.dispatch({ action: 'update-policy', expectedRevision: revision,
        policy: { publicDatasetDownloadPolicy: value } }), refusal)
      assert.equal(readFileSync(path, 'utf8'), saved)
    }
  } finally { await app.close() }
  writeFileSync(path, JSON.stringify({ ...policy, publicDatasetDownloadPolicy: 'auto' }))
  await assert.rejects(testLauncher(root, false, provider), refusal)
})

test('update-policy rejects invalid controls and trust fields without rewriting the saved policy', async t => {
  const { root, provider, path } = setup(t)
  const app = await testLauncher(root, false, provider)
  t.after(() => app.close())
  await app.dispatch({ action: 'configure', policy })
  const { revision } = await app.dispatch({ action: 'get-policy' })
  const saved = readFileSync(path, 'utf8')
  const update = (policy, expectedRevision = revision) => app.dispatch({ action: 'update-policy', expectedRevision, policy })
  const timeouts = [999, 600_001, 1_500.5, '30000', null]
  for (const [field, code, values] of [
    ['probeTimeoutMs', 'INVALID_TIMEOUT', timeouts], ['startupTimeoutMs', 'INVALID_TIMEOUT', timeouts],
    ['concurrency', 'INVALID_UNITS', [0, 1.5, '4', null, Number.MAX_SAFE_INTEGER + 1]],
    ['minBytes', 'INVALID_UNITS', [-1, 1.5, '0', null, Number.MAX_SAFE_INTEGER + 1]],
  ]) {
    for (const value of values) await assert.rejects(update({ [field]: value }), { code })
  }
  for (const field of ['directory', 'digest', 'checkout', 'publicKey', 'trustDomain', 'signingKey', 'pythonSha256']) {
    await assert.rejects(update({ [field]: 'override', concurrency: 1 }), { code: 'INVALID_POLICY' })
    await assert.rejects(app.dispatch({ action: 'update-policy', expectedRevision: revision,
      policy: { concurrency: 1 }, [field]: 'override' }), { code: 'INVALID_POLICY' })
  }
  for (const missing of [undefined, null, 'invalid']) {
    await assert.rejects(app.dispatch({ action: 'update-policy', expectedRevision: missing, policy: { minBytes: 0 } }),
      { code: 'INVALID_POLICY_REVISION' })
  }
  assert.equal(readFileSync(path, 'utf8'), saved)

  const lower = { probeTimeoutMs: 1_000, startupTimeoutMs: 1_000, concurrency: 1, minBytes: 0 }
  const upper = { probeTimeoutMs: 600_000, startupTimeoutMs: 600_000, concurrency: 8, minBytes: 4096 }
  const changed = await update(lower)
  assert.deepEqual(changed.policy, { ...policy, publicDatasetDownloadPolicy: 'bounded-auto', ...lower })
  assert.deepEqual((await update(upper, changed.revision)).policy, { ...policy, publicDatasetDownloadPolicy: 'bounded-auto', ...upper })
})

test('cross-process policy CAS preserves every rate and requires a launcher restart',
  { skip: process.platform === 'win32' }, async t => {
    const { root, provider, path } = setup(t)
    const rates = { flash: rate, 'deepseek-v4-pro': offlinePricing.rates['deepseek-v4-pro'], 'custom-model': { ...rate, input: 8 } }
    const binding = { directory: join(root, 'release'), digest: 'a'.repeat(64) }
    const legacy = { ...binding, rates, budgetCap: 500 }
    writeFileSync(path, JSON.stringify(legacy), { mode: 0o600 })
    const app = await testLauncher(root, false, provider)
    t.after(() => app.close())
    const cli = (action, fields = {}) => spawnSync(process.execPath,
      ['--import', 'tsx/esm', join(import.meta.dirname, '../src/cli.ts'), root, action, JSON.stringify(fields)],
      { env: { TSX_DISABLE_CACHE: '1' }, encoding: 'utf8', timeout: 5000 })
    const get = cli('get-policy')
    assert.equal(get.status, 0, get.stderr)
    const { revision: expectedRevision } = JSON.parse(get.stdout)
    const otherEdit = { expectedRevision, policy: { concurrency: 2, publicDatasetDownloadPolicy: 'ask' } }
    const rename = fs.renameSync
    const inCommit = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === path) {
        assert.equal(statSync(path + '.lock').mode & 0o777, 0o600)
        const busy = cli('update-policy', otherEdit)
        assert.equal(busy.status, 1, busy.stderr)
        assert.deepEqual(JSON.parse(busy.stderr), { error: 'POLICY_LOCK_UNAVAILABLE' })
        assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), legacy)
      }
      return rename(from, to)
    })
    syncBuiltinESMExports()
    let changed
    try {
      changed = await app.dispatch({ action: 'update-policy', expectedRevision, policy: { minBytes: 0 } })
      assert.equal(inCommit.mock.callCount(), 1)
    } finally {
      inCommit.mock.restore()
      syncBuiltinESMExports()
    }
    const source = readFileSync(path, 'utf8')
    assert.deepEqual(JSON.parse(source), { ...legacy, minBytes: 0 })
    assert.equal(statSync(path).mode & 0o777, 0o600)
    assert.equal(existsSync(path + '.lock'), false)
    assert.notEqual(changed.revision, expectedRevision)
    assert.equal(changed.revision, createHash('sha256').update(source).digest('hex'))
    assert.deepEqual(changed.policy.rates, rates)
    assert.equal(changed.effectScope, 'launcher-restart')
    assert.equal((await app.dispatch({ action: 'status' })).usage.fullLauncherRestartRequired, true)
    await assert.rejects(app.dispatch(probe), { code: 'FULL_LAUNCHER_RESTART_REQUIRED' })

    const stale = cli('update-policy', otherEdit)
    assert.equal(stale.status, 1, stale.stderr)
    assert.deepEqual(JSON.parse(stale.stderr), { error: 'POLICY_REVISION_MISMATCH' })
    assert.equal(readFileSync(path, 'utf8'), source)
    const updated = cli('update-policy', { ...otherEdit, expectedRevision: changed.revision })
    assert.equal(updated.status, 0, updated.stderr)
    const latest = await app.dispatch({ action: 'get-policy' })
    assert.deepEqual(JSON.parse(updated.stdout), { ...latest, effectScope: 'launcher-restart' })
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { ...legacy, minBytes: 0, ...otherEdit.policy })

    const retained = await app.dispatch({ action: 'update-policy', expectedRevision: latest.revision, policy: { concurrency: 3 } })
    assert.equal(retained.policy.publicDatasetDownloadPolicy, 'ask')

    const restarted = await testLauncher(root, false, provider)
    try {
      assert.equal((await restarted.dispatch({ action: 'status' })).usage.fullLauncherRestartRequired, false)
      assert.deepEqual(await restarted.dispatch({ action: 'get-policy' }), { revision: retained.revision, policy: retained.policy })
    } finally { await restarted.close() }
  })

test('status skips signature verification while each list loads fresh pack options',
  { skip: process.platform !== 'linux' }, async t => {
    const { root, provider } = setup(t)
    const { release } = installed(t)
    const app = await testLauncher(root, false, provider)
    t.after(() => app.close())
    await app.dispatch({ action: 'configure', policy: { ...policy, ...release } })
    const id = 'map'
    await app.dispatch({ action: 'create', id, mode: 'native', packs: ['gis-pack-vector-data'] })
    await app.dispatch({ action: 'select', id })
    const verification = t.mock.method(crypto, 'verify')
    syncBuiltinESMExports()
    try {
      const { packOptions, releaseCandidates, ...initial } = await app.dispatch({ action: 'list' })
      assert.equal(initial.selected, id)
      assert.equal(packOptions[0].id, 'gis-pack-vector-data')
      assert.deepEqual(releaseCandidates, [])
      const calls = verification.mock.callCount()
      assert.ok(calls > 0)
      for (let poll = 0; poll < 3; poll++) assert.deepEqual(await app.dispatch({ action: 'status' }), initial)
      assert.equal(verification.mock.callCount(), calls)
      assert.deepEqual((await app.dispatch({ action: 'list' })).packOptions, packOptions)
      assert.ok(verification.mock.callCount() > calls)
    } finally {
      verification.mock.restore()
      syncBuiltinESMExports()
    }
  })

test('first configuration validates credentials before publishing policy and starting the writer or listener', async t => {
  const { root, provider, calls, path, host } = setup(t)
  const listen = t.mock.method(Server.prototype, 'listen')
  const gate = Promise.withResolvers()
  const checking = Promise.withResolvers()
  provider.credential = () => {
    checking.resolve()
    return gate.promise
  }
  const app = await testLauncher(root, false, provider)
  try {
    assert.equal((await app.dispatch({ action: 'list' })).usage.requests, 0)
    await assert.rejects(app.dispatch({ action: 'configure', policy: { ...policy, apiKey: key } }), /INVALID_POLICY/)
    const pending = app.dispatch({ action: 'configure', policy })
    const offline = app.probe('flash')
    await checking.promise
    assert.equal(existsSync(path), false)
    assert.equal(existsSync(host), false)
    assert.equal(listen.mock.callCount(), 0)
    gate.resolve(key)
    assert.deepEqual(await pending, { configured: true })
    const saved = readFileSync(path, 'utf8')
    assert.ok(!saved.includes(key))
    assert.deepEqual(JSON.parse(saved).rates, policy.rates)
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600)
    await assert.rejects(app.dispatch({ action: 'configure', policy }), /POLICY_ALREADY_CONFIGURED/)
    await assert.rejects(app.probe('missing', true), /CONFIGURE_TARIFF/)
    assert.deepEqual(await offline, { credential: true, rate: true, connected: null })
    assert.equal(existsSync(host), false)
    assert.equal(listen.mock.callCount(), 0)
    assert.deepEqual(calls, [])
    assert.deepEqual(await app.dispatch(probe), { credential: true, rate: true, connected: true })
    assert.equal(listen.mock.callCount(), 1)
    assert.ok(existsSync(join(host, 'usage.sqlite')))
    assert.deepEqual(calls, [{ model: 'flash', max_tokens: 1, stream: false, messages: [{ role: 'user', content: 'Hi' }] }])
    const usage = await app.dispatch({ action: 'usage' })
    assert.equal(usage.committed, 5)
    assert.equal(usage.requests, 1)
    assert.equal(usage.pending, 0)
  } finally { await app.close() }
})

test('invalid tariffs, private lookup errors and policy drift during validation cannot start billing', async t => {
  const { root, provider, path, host, calls } = setup(t)
  provider.credential = async () => { throw new Error(key) }
  const app = await testLauncher(root, false, provider)
  try {
    for (const input of [0, -1, 1.5, Number.MAX_SAFE_INTEGER]) {
      const rates = { flash: { ...rate, input } }
      await assert.rejects(app.dispatch({ action: 'configure', policy: { rates } }), /INVALID_UNITS/)
    }
    await assert.rejects(app.dispatch({ action: 'configure', policy }), { message: 'CREDENTIAL_UNAVAILABLE' })
    assert.equal(existsSync(path), false)
  } finally { await app.close() }
  writeFileSync(path, JSON.stringify(policy), { mode: 0o600 })
  provider.credential = async () => {
    writeFileSync(path, JSON.stringify({ ...policy, budgetCap: 0 }))
    return key
  }
  const next = await testLauncher(root, false, provider)
  try {
    await assert.rejects(next.dispatch(probe), /FULL_LAUNCHER_RESTART_REQUIRED/)
    assert.equal(existsSync(host), false)
    assert.deepEqual(calls, [])
  } finally { await next.close() }
})

test('an invalid release path leaves the first-run policy available for correction', async t => {
  const { root, provider, path } = setup(t)
  const app = await testLauncher(root, false, provider)
  try {
    await assert.rejects(app.dispatch({ action: 'configure', policy: { ...policy, directory: join(root, 'missing') } }),
      { message: 'CHECK_RELEASE_PATHS' })
    assert.equal(existsSync(path), false)
    assert.deepEqual((await app.dispatch({ action: 'list' })).packOptions, [])
  } finally { await app.close() }
})

test('policy edits require a complete restart and a lower cap includes settled and uncertain probes', async t => {
  const { root, provider, path, calls } = setup(t)
  writeFileSync(path, JSON.stringify(policy), { mode: 0o600 })
  const send = provider.transport
  let attempts = 0
  provider.transport = async (...args) => {
    if (++attempts > 1) throw new Error(key)
    return send(...args)
  }
  const app = await testLauncher(root, false, provider)
  let before
  try {
    await app.dispatch(probe)
    await assert.rejects(app.dispatch(probe), { message: 'PROBE_FAILED' })
    before = await app.dispatch({ action: 'usage' })
    assert.equal(before.committed, 205)
    assert.equal(before.pending, 1)
    assert.equal(before.requests, 2)
    assert.equal(before.fullLauncherRestartRequired, false)
    for (const text of ['{', JSON.stringify({ ...policy, budgetCap: 204 })]) {
      writeFileSync(path, text)
      const { usage } = await app.dispatch({ action: 'list' })
      assert.deepEqual(usage, await app.dispatch({ action: 'usage' }))
      assert.equal(usage.fullLauncherRestartRequired, true)
      assert.match(usage.warning, /entire launcher.*one instance.*proxy and ledger/)
      assert.equal(usage.budgetCap, 500)
      await assert.rejects(app.dispatch({ action: 'start', id: 'map' }), /FULL_LAUNCHER_RESTART_REQUIRED/)
      await assert.rejects(app.dispatch(probe), /FULL_LAUNCHER_RESTART_REQUIRED/)
    }
  } finally { await app.close() }
  const restarted = await testLauncher(root, false, provider)
  try {
    const after = { ...before, budgetCap: 204 }
    assert.deepEqual(await restarted.dispatch({ action: 'usage' }), after)
    await assert.rejects(restarted.dispatch(probe), { message: 'BUDGET' })
    assert.deepEqual(await restarted.dispatch({ action: 'usage' }), after)
    assert.equal(calls.length, 1)
    assert.equal(attempts, 2)
  } finally { await restarted.close() }
})

async function workbench(t, fields, memory = false) {
  const { root, provider, calls } = setup(t)
  const { release } = installed(t, `
    import { writeFileSync } from 'node:fs'
    writeFileSync('launch.json', JSON.stringify({
      patch: process.argv[process.argv.indexOf('--patch') + 1],
      snapshot: process.env.GIS_DOCTOR_SNAPSHOT,
      semanticQa: process.env.GIS_MAP_SEMANTIC_QA,
      publicDatasetDownloadPolicy: process.env.GIS_PUBLIC_DATASET_DOWNLOAD_POLICY,
      python: process.env.GIS_HOST_PYTHON,
      profile: process.argv[process.argv.indexOf('--profile') + 1],
    }))
    console.log('dsh web: http://127.0.0.1:3210/?token=fixture')
    process.stdin.ref()
  `)
  const app = await testLauncher(root, memory, provider)
  await app.dispatch({ action: 'configure', policy: { ...policy, ...release, ...fields } })
  async function start(id) {
    await app.dispatch({ action: 'create', id, mode: 'native', packs: ['gis-pack-vector-data'] })
    await app.dispatch({ action: 'start', id })
    return JSON.parse(readFileSync(join(root, 'instances', id, 'workspace', 'launch.json'), 'utf8'))
  }
  return { app, calls, start }
}

test('the signed child receives the verified interpreter and the configured readiness deadline',
  { skip: process.platform !== 'linux' }, async t => {
    const startupTimeoutMs = 45123
    const { app, start } = await workbench(t, { startupTimeoutMs })
    const timer = t.mock.method(globalThis, 'setTimeout')
    try {
      const launch = await start('map')
      assert.equal(launch.python, trustedPython())
      assert.equal(launch.semanticQa, undefined)
      assert.ok(timer.mock.calls.some(call => call.arguments[1] === startupTimeoutMs))
    } finally {
      timer.mock.restore()
      await app.close()
    }
  })

test('the GIS Host receives the effective dataset download policy and disables standalone providers',
  { skip: process.platform !== 'linux' }, async t => {
    for (const [fields, expected] of [[{}, 'bounded-auto'], [{ publicDatasetDownloadPolicy: 'ask' }, 'ask']]) {
      const { app, start } = await workbench(t, fields)
      try {
        const launch = await start('map')
        assert.equal(launch.publicDatasetDownloadPolicy, expected)
        const rows = load(readFileSync(launch.patch, 'utf8'))
        for (const id of ['web-deepseek-api', 'web-search-exa']) {
          assert.equal(rows.findLast(row => row.id === id)?.disabled, true)
        }
      } finally { await app.close() }
    }
  })

test('the launcher binds map review to an explicitly approved tariff and passes the quote to the Host',
  { skip: process.platform !== 'linux' }, async t => {
    const semanticQa = { allowImageEgress: true, model: 'flash', maxDimension: 3000, maxPixels: 9000000,
      maxPngBytes: 2000000, maxOutputTokens: 80, maxCostNanoUsd: 200, timeoutMs: 5000 }
    const { app, start } = await workbench(t, { semanticQa, visionModels: ['flash'] })
    try {
      const launch = await start('map')
      assert.deepEqual(JSON.parse(launch.semanticQa), {
        policy: { ...semanticQa, provider: 'deepseek-official' }, reservationNanoUsd: reservation(rate),
      })
      const chat = { model: 'flash', max_tokens: 5, messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', data: 'AQ==' } },
      ] }] }
      const response = await app.messages('map', 'map-image', JSON.stringify(chat), AbortSignal.timeout(5000))
      assert.equal(response.status, 200)
      await response.body.cancel()
    } finally { await app.close() }
  })

test('first chat uses the single probed model from the signed workbench launch patch',
  { skip: process.platform !== 'linux' }, async t => {
    const model = 'deepseek-v4-pro'
    const { app, calls, start } = await workbench(t, { rates: { [model]: rate } })
    try {
      await app.dispatch({ ...probe, model })
      const { patch } = await start('map')
      const rows = load(readFileSync(patch, 'utf8'))
      const selection = rows.find(row => row.id === 'agent-default-model').config
      assert.deepEqual(selection, { provider: 'deepseek-official', model })
      assert.deepEqual(rows.find(row => row.id === 'llm-deepseek').config,
        { apiKeyEnv: 'GIS_SESSION_TOKEN', visionMode: 'inline-only' })
      const chat = { model: selection.model, max_tokens: 5, messages: [{ role: 'user', content: 'Map' }] }
      const response = await app.messages('map', 'first', JSON.stringify(chat), AbortSignal.timeout(5000))
      assert.equal(response.status, 200)
      await response.body.cancel()
      assert.deepEqual(calls.map(call => call.model), [model, model])
    } finally { await app.close() }
  })

test('only the instance private deployment file supplies configuration to the signed compiler',
  { skip: process.platform !== 'linux' }, async t => {
    const { root, provider } = setup(t)
    const signed = installed(t, `
      import assert from 'node:assert/strict'
      import { readFileSync, writeFileSync } from 'node:fs'
      assert.equal(process.env.GIS_PACK_CONFIG, undefined)
      writeFileSync('launch.yml', readFileSync(process.argv[process.argv.indexOf('--patch') + 1]))
      console.log('dsh web: http://127.0.0.1:3210/?token=fixture')
      process.stdin.ref()
    `)
    const { release, domain } = signed
    const app = await testLauncher(realpathSync(root), false, provider)
    try {
      await app.dispatch({ action: 'configure', policy: { ...policy, ...release } })
      const packs = ['gis-pack-vector-data']
      await app.dispatch({ action: 'create', id: 'map', mode: 'native', packs })
      const dir = join(realpathSync(root), 'instances', 'map')
      const deploy = join(dir, 'pack-config.json')
      const untrusted = join(dir, 'workspace', 'pack-config.json')
      writeFileSync(untrusted, 'invalid JSON', { mode: 0o600 })
      const previous = process.env.GIS_PACK_CONFIG
      process.env.GIS_PACK_CONFIG = untrusted
      t.after(() => {
        if (previous === undefined) delete process.env.GIS_PACK_CONFIG
        else process.env.GIS_PACK_CONFIG = previous
      })
      const verify = () => app.dispatch({ action: 'verify', id: 'map', packConfigPath: untrusted })
      assert.equal(load((await verify()).patch)[0].config, undefined)
      assert.throws(() => prepare(release, packs, false, domain, untrusted, dir), /UNSAFE_PACK_CONFIG/u)

      symlinkSync(untrusted, deploy)
      await assert.rejects(verify(), /UNSAFE_PACK_CONFIG/u)
      rmSync(deploy)
      linkSync(untrusted, deploy)
      await assert.rejects(verify(), /UNSAFE_PACK_CONFIG/u)
      rmSync(deploy)
      const config = { workspaceRoot: join(dir, 'workspace') }
      writeFileSync(deploy, JSON.stringify({ 'gis-spatial-db': config }), { mode: 0o600 })
      chmodSync(deploy, 0o644)
      await assert.rejects(verify(), /UNSAFE_PACK_CONFIG/u)
      chmodSync(deploy, 0o600)
      const preview = await verify()
      assert.equal(prepare(release, packs, false, domain, deploy, dir).overlay.patch, preview.patch)
      assert.deepEqual(load(preview.patch)[0].config, config)
      await app.dispatch({ action: 'start', id: 'map', packConfigPath: untrusted })
      const patch = load(readFileSync(join(dir, 'workspace', 'launch.yml'), 'utf8'))
      assert.deepEqual(patch[0].config, config)
      await app.dispatch({ action: 'stop', id: 'map' })
    } finally { await app.close() }
  })

test('startup and explicit rechecks apply the same disk policy and replace only live snapshots',
  { skip: process.platform !== 'linux' }, async t => {
    const minBytes = Number.MAX_SAFE_INTEGER
    const { app, start } = await workbench(t, { minBytes }, true)
    let free = minBytes - 1
    const disk = t.mock.method(fs, 'statfsSync', () => ({ bavail: free, bsize: 1 }))
    const run = childProcess.spawnSync
    const commands = t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
      if (command === 'gdbus') return { status: 1, stdout: '' }
      if (['which', '/usr/bin/python3', '/usr/bin/bwrap'].includes(command) && options?.timeout === 5000) {
        if (command === '/usr/bin/bwrap' && args.includes('--unshare-all')) {
          return { status: 0, stdout: args.includes('offscreen') ? 'gis-pyqgis-render-ok' : 'gis-hardware-ok' }
        }
        return { status: 0, stdout: 'ok' }
      }
      return run(command, args, options)
    })
    syncBuiltinESMExports()
    const read = path => JSON.parse(readFileSync(path, 'utf8'))
    const check = () => app.dispatch({ action: 'gis-doctor', mode: 'native' })
    try {
      const { snapshot, profile } = await start('map')
      const other = await start('second')
      assert.equal(read(snapshot).profiles[0].ready, false)
      const low = await check()
      assert.equal(low.minBytes, minBytes)
      assert.equal(low.ready, false)
      assert.ok(!low.checks.some(row => row.name === 'keyring'))
      const stale = { ...read(snapshot), observedAt: Date.now() - 16 * 60_000 }
      writeFileSync(snapshot, JSON.stringify(stale))
      const previous = statSync(snapshot)
      free = minBytes
      await app.dispatch({ action: 'list' })
      assert.deepEqual(read(snapshot), stale)
      const before = Date.now()
      assert.equal((await check()).ready, true)
      for (const file of [snapshot, other.snapshot]) {
        const info = statSync(file)
        assert.ok(info.size <= 64 * 1024)
        assert.equal(info.mode & 0o777, 0o600)
        const report = read(file)
        assert.deepEqual(Object.keys(report).sort(),
          ['capabilities', 'degraded', 'engine', 'mode', 'observedAt', 'packs', 'profiles', 'ready', 'schemaVersion', 'ttlMs'])
        const { schemaVersion, observedAt, profiles, capabilities, mode, engine, packs, ready, degraded, ttlMs } = report
        assert.ok(observedAt >= before && observedAt <= Date.now())
        assert.equal(schemaVersion, 2)
        assert.equal(ttlMs, 60_000)
        // The Worker samples the actual volume independently of the launcher's mocked statfs.
        assert.equal(ready, false)
        assert.deepEqual(profiles, [{ name: profile, ready, degraded }])
        assert.deepEqual({ mode, engine, packs }, { mode: 'native', engine: 'docker', packs: ['gis-pack-vector-data'] })
        assert.equal(capabilities.core_vector_table.status, 'blocked')
        assert.equal(capabilities.oci_sandbox.reason.code, 'OCI_NOT_PROBED')
      }
      assert.notEqual(statSync(snapshot).ino, previous.ino)
      await app.dispatch({ action: 'stop', id: 'second' })
      free = minBytes - 1
      assert.equal((await check()).ready, false)
      assert.equal(read(snapshot).profiles[0].ready, false)
      assert.equal(existsSync(other.snapshot), false)
    } finally {
      commands.mock.restore()
      disk.mock.restore()
      syncBuiltinESMExports()
      await app.close()
    }
  })

test('a running instance retains its original budget and a second launcher cannot delete it',
  { skip: process.platform !== 'linux' }, async t => {
    const { root, provider, path, calls } = setup(t)
    const { release } = installed(t, `
      import { createServer } from 'node:http'
      const server = createServer()
      server.listen(0, '127.0.0.1', () => console.log('dsh web: http://127.0.0.1:' + server.address().port + '/?token=fixture'))
      process.on('SIGTERM', () => server.close())
    `)
    const app = await testLauncher(root, false, provider)
    const id = 'map'
    try {
      await app.dispatch({ action: 'configure', policy: { ...policy, ...release } })
      await app.dispatch({ action: 'create', id, mode: 'native', packs: ['gis-pack-vector-data'] })
      await app.dispatch({ action: 'start', id })
      const other = await testLauncher(root, false, provider)
      try {
        await assert.rejects(other.dispatch({ action: 'delete', id }), /LEDGER_UNAVAILABLE/)
      } finally { await other.close() }
      writeFileSync(path, JSON.stringify({ ...policy, ...release, budgetCap: 0 }))
      const body = JSON.stringify({ model: 'flash', max_tokens: 5, messages: [] })
      const response = await app.messages(id, 'original', body, AbortSignal.timeout(5000))
      assert.equal(response.status, 200)
      await response.body?.cancel()
      assert.equal(calls.length, 1)
      await app.dispatch({ action: 'stop', id })
      await assert.rejects(app.dispatch({ action: 'start', id }), /FULL_LAUNCHER_RESTART_REQUIRED/)
      assert.equal((await app.dispatch({ action: 'usage' })).budgetCap, 500)
    } finally { await app.close() }
  })

test('CLI checks host credentials without echoing file contents or opening a ledger',
  { skip: process.platform !== 'linux' }, t => {
    const { root, host, path } = setup(t)
    const file = join(setup(t).root, 'private.env')
    const run = (action, data) => spawnSync(process.execPath,
      [join(import.meta.dirname, '../src/cli.ts'), root, action, JSON.stringify(data), '--authorize-memory'],
      { env: { GIS_LAUNCHER_ENV_FILE: file }, timeout: 5000, encoding: 'utf8' })
    writeFileSync(file, 'DEEPSEEK_API_KEY=' + key, { mode: 0o600 })
    const configured = run('configure', { policy: { ...policy, publicDatasetDownloadPolicy: 'ask' } })
    const valid = run('probe', { model: 'flash' })
    writeFileSync(file, 'API_KEY=' + key + '\nAPI_MODEL=flash\nAPI_BASE_URL=bad-' + key)
    const invalid = run('probe', { model: 'flash' })
    for (const proc of [configured, valid, invalid]) assert.ok(!(proc.stdout + proc.stderr).includes(key))
    assert.equal(configured.status, 0)
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).publicDatasetDownloadPolicy, 'ask')
    assert.deepEqual(JSON.parse(valid.stdout), { credential: true, rate: true, connected: null })
    assert.equal(invalid.status, 1)
    assert.deepEqual(JSON.parse(invalid.stderr), { error: 'CREDENTIAL_UNAVAILABLE' })
    assert.equal(existsSync(host), false)
  })
