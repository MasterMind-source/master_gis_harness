/** Instance isolation at the signed DSH process boundary. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createPrivateFile, privateDir } from '../src/common.ts'
import { doctor } from '../src/doctor.ts'
import { testLauncher } from '../src/index.ts'
import { prepare } from '../src/packs.ts'
import { supervise } from '../src/supervisor.ts'
import { installed, switchHost } from './release-fixture.mjs'

function environment(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const before = process.env[name]
    process.env[name] = value
    t.after(() => {
      if (before === undefined) delete process.env[name]
      else process.env[name] = before
    })
  }
}

function setup(t, bin = '', withDeveloper = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gis-isolation-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const release = installed(t, bin, withDeveloper)
  function launch(name, packs = ['gis-pack-vector-data'], authorize = false) {
    const dir = join(root, name)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    return supervise({ dir, ...release, authorize, defaultModel: 'deepseek-flash', minBytes: 2 ** 30,
      config: { mode: 'native', engine: 'docker', packs },
      session: { token: 'a'.repeat(43), revoke: async () => {} }, url: 'http://127.0.0.1:1', graceMs: 200, readyMs: 5000 })
  }
  return { root, launch, ...release }
}

test('the Host receives priced search policy and guards both auth headers', { skip: process.platform !== 'linux' }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gis-search-launch-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { release } = installed(t, `
    import assert from 'node:assert/strict'
    import { randomUUID } from 'node:crypto'
    import { once } from 'node:events'
    import { readFileSync } from 'node:fs'
    import { createServer } from 'node:http'
    const { GIS_SESSION_TOKEN: token, DEEPSEEK_BASE_URL: origin, GIS_WEB_SEARCH_BASE_URL: baseURL,
      GIS_WEB_SEARCH_MODEL: model, GIS_WEB_SEARCH_MAX_USES: cap } = process.env
    assert.equal(baseURL, origin + '/v1')
    assert.equal(model, 'priced-search')
    assert.equal(cap, '2')
    const patch = readFileSync(process.argv[process.argv.indexOf('--patch') + 1], 'utf8')
    assert.ok(patch.includes('- id: web-deepseek-api\\n  disabled: true\\n'))
    const endpoint = baseURL + '/messages'
    const search = headers => new Request(endpoint, { method: 'POST', headers: {
      ...headers, 'x-request-id': randomUUID(), 'content-type': 'application/json',
    }, body: JSON.stringify({ model, max_tokens: 10, messages: [{ role: 'user', content: 'find data' }],
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: Number(cap) }] }) })
    for (const headers of [
      { authorization: 'bearer ' + token },
      { 'x-api-key': token },
      { authorization: 'Bearer ' + token, 'x-api-key': token },
    ]) {
      const response = await fetch(search(headers))
      assert.equal(response.status, 200)
      await response.text()
    }
    for (const headers of [
      { authorization: 'Bearer ' + token, 'x-api-key': 'other' },
      { authorization: 'Bearer other', 'x-api-key': token },
      { authorization: 'Basic other', 'x-api-key': token },
      { authorization: 'Bearer ' + token + ', Bearer other' },
      { 'x-api-key': token + ', other' },
      { authorization: 'Bearer other', 'x-api-key': 'different' },
    ]) {
      const response = await fetch(search(headers))
      assert.equal(response.status, 401)
      assert.deepEqual(await response.json(), { error: 'CONFLICTING_CREDENTIALS' })
    }

    const rpc = createServer((req, res) => {
      assert.equal(req.headers.authorization, 'Bearer workbench')
      assert.equal(req.headers['x-api-key'], 'workbench')
      res.end('rpc')
    })
    rpc.listen(0, '127.0.0.1')
    await once(rpc, 'listening')
    const rpcURL = 'http://127.0.0.1:' + rpc.address().port
    await assert.rejects(fetch(rpcURL, { headers: { authorization: 'Bearer ' + token } }), /Proxy route refused/)
    await assert.rejects(fetch(rpcURL, { headers: { 'x-api-key': token } }), /Proxy route refused/)
    assert.equal(await (await fetch(rpcURL, {
      headers: { authorization: 'Bearer workbench', 'x-api-key': 'workbench' },
    })).text(), 'rpc')
    rpc.close()
    console.log('dsh web: ' + rpcURL + '/?token=local')
    process.stdin.ref()
  `)
  const forwarded = []
  const app = await testLauncher(root, false, {
    credential: async () => 'fixture-private-credential',
    async transport(body) {
      forwarded.push(JSON.parse(body))
      return Object.assign(Readable.from([JSON.stringify({ type: 'message', model: 'priced-search',
        usage: { input_tokens: 1, output_tokens: 1, server_tool_use: { web_search_requests: 1 } },
      })]), { statusCode: 200, complete: true })
    },
  })
  try {
    const dispatch = (action, fields = {}) => app.dispatch({ action, id: 'map', ...fields })
    const webSearch = { model: 'priced-search', maxUses: 2, unitPriceNanoUsd: 9 }
    const rate = { context: 100, input: 1, output: 1 }
    const policy = { ...release, rates: { 'deepseek-flash': rate, 'priced-search': rate }, startupTimeoutMs: 5000 }
    await assert.rejects(dispatch('configure', { policy: { ...policy, webSearch: { ...webSearch, model: 'deepseek-v4-flash' } } }),
      { code: 'CONFIGURE_SEARCH_TARIFF' })
    await dispatch('configure', { policy: { ...policy, webSearch } })
    assert.deepEqual((await dispatch('get-policy')).policy.webSearch, webSearch)
    await dispatch('create', { mode: 'native', packs: ['gis-pack-vector-data'] })
    await dispatch('start')
    assert.deepEqual(forwarded.map(({ model, tools }) => ({ model, tools })), Array.from({ length: 3 }, () => ({
      model: webSearch.model, tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 2 }],
    })))
    const usage = await dispatch('usage')
    assert.equal(usage.searchRequests, 3)
    assert.equal(usage.searchCostNanoUsd, 27)
  } finally {
    await app.close()
  }
})

test('the signed Host starts with the private instance workspace as its durable default', async t => {
  const { root, launch } = setup(t, `
    import assert from 'node:assert/strict'
    import { readFileSync } from 'node:fs'
    import { join } from 'node:path'
    const { DSH_HOME, DSH_FS_READ_ROOTS, GIS_WORKSPACE_ROOT } = process.env
    const { global, tables } = JSON.parse(readFileSync(join(DSH_HOME, 'storages', 'workspace.json'), 'utf8'))
    const selected = tables.workspaces[global.defaultWorkspaceId]
    assert.equal(selected.path, DSH_FS_READ_ROOTS)
    assert.equal(selected.path, GIS_WORKSPACE_ROOT)
    assert.equal(selected.path, process.cwd())
    console.log('dsh web: http://127.0.0.1:3210/?token=local')
    process.stdin.ref()
  `)
  const unit = { name: 'workspace', version: 2 }
  const oldTime = '2026-01-01T00:00:00.000Z'
  const storagePath = name => join(root, name, 'home', 'storages', 'workspace.json')
  const workspacePath = name => join(root, name, 'workspace')
  function seed(name, document) {
    const path = storagePath(name)
    const json = JSON.stringify(document, null, 2) + '\n'
    privateDir(dirname(path))
    createPrivateFile(path, json)
    return json
  }
  async function load(name) {
    const host = launch(name)
    try {
      await host.ready
      return readFileSync(storagePath(name), 'utf8')
    } finally { await host.stop() }
  }

  await t.test('fresh instance uses the workspace v2 document', async () => {
    const name = 'fresh'
    const path = storagePath(name)
    const document = JSON.parse(await load(name))
    const id = document.global.defaultWorkspaceId
    const { createdAt } = document.tables.workspaces[id]
    assert.match(id, /^[0-9a-f-]{36}$/)
    assert.equal(new Date(createdAt).toISOString(), createdAt)
    assert.deepEqual(document, {
      unit,
      global: { initialized: true, workspaceIds: [id], archivedSessionIds: [], pinnedSessionIds: [], defaultWorkspaceId: id },
      tables: { workspaces: { [id]: { path: workspacePath(name), title: 'workspace', sessionIds: [],
        createdAt, updatedAt: createdAt } } },
    })
    if (process.platform !== 'win32') {
      assert.equal(statSync(path).mode & 0o777, 0o600)
      assert.equal(statSync(dirname(path)).mode & 0o777, 0o700)
      assert.equal(statSync(dirname(dirname(path))).mode & 0o777, 0o700)
    }
  })

  await t.test('an existing workspace keeps its ID, title and session membership when bound', async () => {
    const name = 'existing'
    const id = 'existing-workspace'
    const sessionIds = ['prior-session']
    const previous = {
      unit,
      global: { initialized: true, workspaceIds: [id], pinnedSessionIds: sessionIds },
      tables: { workspaces: { [id]: { path: workspacePath(name), title: 'My GIS work', sessionIds,
        createdAt: oldTime, updatedAt: oldTime } } },
    }
    seed(name, previous)
    const json = await load(name)
    assert.deepEqual(JSON.parse(json), {
      ...previous,
      global: { ...previous.global, defaultWorkspaceId: id },
    })
    assert.equal(await load(name), json)
  })

  await t.test('a stock default stays registered alongside the newly bound instance workspace', async () => {
    const name = 'legacy'
    const id = 'stock'
    const previous = {
      unit,
      global: { initialized: true, workspaceIds: [id], archivedSessionIds: ['old-session'], pinnedSessionIds: [],
        defaultWorkspaceId: id },
      tables: { workspaces: { [id]: { path: join(root, 'default-workspace'), title: 'default-workspace',
        sessionIds: [], createdAt: oldTime, updatedAt: oldTime } } },
    }
    seed(name, previous)
    const json = await load(name)
    const after = JSON.parse(json)
    const selected = after.global.defaultWorkspaceId
    assert.notEqual(selected, id)
    const added = after.tables.workspaces[selected]
    assert.equal(added.path, workspacePath(name))
    assert.ok(added.createdAt > oldTime)
    assert.deepEqual(after, {
      ...previous,
      global: { ...previous.global, defaultWorkspaceId: selected, workspaceIds: [selected, id] },
      tables: { workspaces: { ...previous.tables.workspaces, [selected]: added } },
    })
    assert.equal(await load(name), json)
  })

  await t.test('an unsupported workspace version is left byte-identical', () => {
    const name = 'unsupported'
    const json = seed(name, {
      unit: { ...unit, version: 3 },
      global: { initialized: true, workspaceIds: [] },
      tables: { workspaces: {} },
    })
    assert.throws(() => launch(name), { code: 'CHECK_POLICY_STORAGE_AND_INSTANCE' })
    assert.equal(readFileSync(storagePath(name), 'utf8'), json)
  })
})

test('signed children use private sibling roots and a fresh doctor result for each process', async t => {
  const { root, launch } = setup(t, `
    import { writeFileSync } from 'node:fs'
    import { basename, dirname } from 'node:path'
    const { DSH_HOME: home, GIS_WORKSPACE_ROOT: workspace, DSH_FS_READ_ROOTS: read,
      GIS_ASSET_ROOT: assets, GIS_ASSET_IMPORT_ROOT: imports, GIS_DOCTOR_SNAPSHOT: snapshot,
      GIS_QGIS_PROCESSING_SHA256: digest, GIS_SCIENTIFIC_MEMORY_TIER_GIB: tier } = process.env
    const leaked = ['GIS_OTHER', 'DEEPSEEK_API_KEY', 'GIS_LAUNCHER_ENV_FILE',
      'GIS_WEB_SEARCH_BASE_URL', 'GIS_WEB_SEARCH_MODEL', 'GIS_WEB_SEARCH_MAX_USES'].some(key => key in process.env)
    writeFileSync('receipt.json', JSON.stringify({ home, workspace, read, assets, imports, snapshot,
      digest, tier, leaked, profile: process.argv[3] }))
    if (basename(dirname(workspace)) === 'second') process.exit(1)
    console.log('dsh web: http://127.0.0.1:3210/?token=local')
    process.stdin.ref()
  `)
  const digest = 'ab'.repeat(32)
  environment(t, {
    GIS_ASSET_ROOT: root, GIS_ASSET_IMPORT_ROOT: root, GIS_WORKSPACE_ROOT: root,
    DSH_FS_READ_ROOTS: root, GIS_DOCTOR_SNAPSHOT: join(root, 'forged.json'), GIS_OTHER: 'ambient',
    GIS_QGIS_PROCESSING_SHA256: digest, GIS_SCIENTIFIC_MEMORY_TIER_GIB: '6', DEEPSEEK_API_KEY: 'fixture',
    GIS_LAUNCHER_ENV_FILE: join(root, 'unused'),
    GIS_WEB_SEARCH_BASE_URL: 'https://untrusted.test/v1', GIS_WEB_SEARCH_MODEL: 'unpriced', GIS_WEB_SEARCH_MAX_USES: '99',
  })
  function receipt(name) {
    const dir = join(root, name)
    const workspace = join(dir, 'workspace')
    const row = JSON.parse(readFileSync(join(workspace, 'receipt.json'), 'utf8'))
    assert.equal(row.workspace, workspace)
    assert.equal(row.read, workspace)
    assert.equal(row.digest, digest)
    assert.equal(row.tier, '6')
    assert.equal(row.leaked, false)
    assert.equal(row.profile, 'gis-core')
    const siblings = new Set([row.workspace, row.home, row.assets, row.imports])
    assert.equal(siblings.size, 4)
    for (const path of siblings) {
      assert.equal(dirname(realpathSync(path)), dir)
      assert.ok(statSync(path).isDirectory())
    }
    assert.equal(dirname(row.snapshot), dir)
    return row
  }
  const started = Date.now()
  const first = launch('first')
  let snapshot
  try {
    await first.ready
    const row = receipt('first')
    snapshot = row.snapshot
    const info = statSync(snapshot)
    if (process.platform !== 'win32') assert.equal(info.mode & 0o777, 0o600)
    const report = JSON.parse(readFileSync(snapshot, 'utf8'))
    assert.ok(report.observedAt >= started && report.observedAt <= Date.now())
    const { capabilities, ready, degraded } = doctor('native', join(root, 'first'), 2 ** 30, undefined, false, {
      engine: 'docker', packs: ['gis-pack-vector-data'], authoringAuthorized: false,
    })
    assert.deepEqual(report, {
      schemaVersion: 2, observedAt: report.observedAt, ttlMs: 60_000, profiles: [{ name: row.profile, ready, degraded }],
      capabilities, ready, degraded, mode: 'native', engine: 'docker', packs: ['gis-pack-vector-data'],
    })

    const second = launch('second')
    try {
      await assert.rejects(second.ready, /DSH_EXITED/)
      await second.exit
      assert.equal(existsSync(receipt('second').snapshot), false)
      assert.equal(statSync(snapshot).mtimeMs, info.mtimeMs)
    } finally {
      if (process.platform === 'win32') await assert.rejects(second.stop(), { code: 'CHECK_CLEANUP_LOG' })
      else await second.stop()
    }
  } finally { await first.stop() }
  assert.equal(existsSync(snapshot), false)
  assert.equal(existsSync(join(root, 'first', 'dev-extensions')), false)
  assert.throws(() => launch('missing-dev', ['gis-pack-geoai-dev'], true), { code: 'PACK_SET_INVALID' })
  assert.equal(existsSync(join(root, 'missing-dev', 'dev-extensions')), false)
})

test('Doctor refresh joins one worker, fences a superseded result and drains on stop',
  { skip: process.platform !== 'linux', timeout: 15_000 }, async t => {
    const { root, launch } = setup(t, `
      import { writeFileSync } from 'node:fs'
      writeFileSync('snapshot', process.env.GIS_DOCTOR_SNAPSHOT)
      console.log('dsh web: http://127.0.0.1:3210/?token=local')
      process.stdin.ref()
    `)
    const timers = setTimeout
    const refreshTimer = ms => ms === 0 || (ms >= 25_000 && ms <= 30_000)
    const scheduled = t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) =>
      timers(callback, refreshTimer(ms) ? 60_000 : ms, ...args))
    const host = launch('map')
    const cli = join(root, 'docker')
    const released = cli + '.release'
    const runs = cli + '.runs'
    function runScheduledRefresh() {
      const call = scheduled.mock.calls.findLast(({ arguments: [, ms] }) => refreshTimer(ms))
      assert.ok(call)
      assert.equal(call.result.hasRef(), false)
      clearTimeout(call.result)
      call.arguments[0]()
      return host.refreshDoctor()
    }
    async function waitForRuns(count) {
      const stopAt = Date.now() + 3000
      while (!existsSync(runs) || readFileSync(runs, 'utf8').length < count) {
        assert.ok(Date.now() < stopAt, 'Doctor worker did not reach the fixture CLI')
        await delay(10)
      }
      assert.equal(readFileSync(runs, 'utf8'), '.'.repeat(count))
    }
    try {
      await host.ready
      const path = readFileSync(join(root, 'map', 'workspace', 'snapshot'), 'utf8')
      const initial = readFileSync(path, 'utf8')
      writeFileSync(cli, '#!/bin/sh\nprintf . >> "$0.runs"\nwhile [ ! -f "$0.release" ]; do sleep 0.02; done\n', { mode: 0o700 })
      environment(t, { PATH: root + delimiter + process.env.PATH })
      const old = runScheduledRefresh()
      assert.equal(host.refreshDoctor(), old)
      await waitForRuns(1)
      host.advanceDoctorGeneration()
      writeFileSync(released, '')
      assert.equal(await old, true)
      assert.equal(readFileSync(path, 'utf8'), initial)

      assert.equal(await runScheduledRefresh(), true)
      await waitForRuns(2)
      const renewed = JSON.parse(readFileSync(path, 'utf8'))
      assert.ok(renewed.observedAt > JSON.parse(initial).observedAt)
      assert.equal(renewed.ttlMs, 60_000)
      assert.equal(renewed.mode, 'native')

      rmSync(released)
      const expired = host.refreshDoctor()
      await waitForRuns(3)
      const afterExpiry = Date.now() + 61_000
      const clock = t.mock.method(Date, 'now', () => afterExpiry)
      try {
        writeFileSync(released, '')
        assert.equal(await expired, false)
        assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), renewed)
      } finally { clock.mock.restore() }

      rmSync(released)
      const last = host.refreshDoctor()
      await waitForRuns(4)
      let stopped = false
      const stopping = host.stop().then(() => { stopped = true })
      await delay(25)
      assert.equal(stopped, false)
      writeFileSync(released, '')
      await stopping
      assert.equal(await last, true)
      assert.equal(existsSync(path), false)
    } finally {
      writeFileSync(released, '')
      await host.stop()
    }
  })

for (const action of ['stop', 'switch-packs']) {
  test(`OCI Doctor cleanup failure blocks ${action} verification`,
    { skip: process.platform !== 'linux', timeout: 20_000 }, async t => {
      const fixtureDir = realpathSync(mkdtempSync(join(tmpdir(), 'gis-oci-doctor-')))
      t.after(() => rmSync(fixtureDir, { recursive: true, force: true }))
      const root = join(fixtureDir, 'launcher')
      const { release } = installed(t, switchHost + '\nprocess.stdin.once("end", () => process.exit(0))', false, true)
      const cli = join(fixtureDir, 'docker')
      const blocked = cli + '.blocked'
      const reached = cli + '.reached'
      const released = cli + '.release'
      writeFileSync(cli, `#!/bin/sh
if [ "$1" = context ]; then
  printf 'unix:///run/gis-test-engine.sock\n'
  exit 0
fi
[ "$1" = --host=unix:///run/gis-test-engine.sock ] || exit 2
case "$2" in
  info) printf 'linux\n' ;;
  image) printf 'sha256:${'1'.repeat(64)}\n' ;;
  inspect) printf '{"ExitCode":0,"OOMKilled":false,"Running":false}\n' ;;
  create|start) ;;
  rm)
    if [ -f "$0.blocked" ]; then
      touch "$0.reached"
      while [ ! -f "$0.release" ]; do sleep 0.02; done
      exit 1
    fi ;;
  ps)
    case "$*" in
      *name=gis-oci-probe-*) printf 'probe-remains\n' ;;
    esac ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 })
      environment(t, { PATH: fixtureDir + delimiter + process.env.PATH })
      const timers = setTimeout
      const isRefreshTimer = ms => ms === 0 || (ms >= 25_000 && ms <= 30_000)
      const scheduled = t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) =>
        timers(callback, isRefreshTimer(ms) ? 60_000 : ms, ...args))
      const app = await testLauncher(root, false, { credential: async () => 'fixture-private-credential', transport: assert.fail })
      let closing
      const close = () => closing ??= app.close()
      const dispatch = (action, fields = {}) => app.dispatch({ action, id: 'map', ...fields })
      const dir = join(root, 'instances', 'map')
      const workspace = join(dir, 'workspace')
      function refreshTimers() {
        return scheduled.mock.calls.filter(({ arguments: [, ms] }) => isRefreshTimer(ms))
      }
      async function waitFor(ready) {
        const deadline = Date.now() + 4000
        while (!await ready()) {
          assert.ok(Date.now() < deadline, 'Timed out waiting for the Doctor or Host fixture')
          await delay(10)
        }
      }
      try {
        await dispatch('configure', { policy: { ...release, rates: { flash: { context: 100, input: 1, output: 2 } },
          probeTimeoutMs: 5000, startupTimeoutMs: 5000 } })
        const packs = ['gis-pack-vector-data']
        await dispatch('create', { mode: 'oci', packs })
        const { url } = await dispatch('start')
        const snapshot = join(dir, readdirSync(dir).find(name => name.endsWith('.doctor.json')))
        const initial = readFileSync(snapshot, 'utf8')
        assert.equal(JSON.parse(initial).capabilities.oci_sandbox.status, 'ready')
        writeFileSync(blocked, '')
        const timer = refreshTimers().at(-1)
        assert.ok(timer)
        clearTimeout(timer.result)
        timer.arguments[0]()
        await waitFor(() => existsSync(reached))

        if (action === 'stop') {
          const exited = app.exited('map')
          assert.ok(exited)
          const stopping = assert.rejects(dispatch('stop'), { code: 'CHECK_CLEANUP_LOG' })
          await exited
          writeFileSync(released, '')
          await stopping
        } else {
          writeFileSync(join(workspace, 'hold'), '')
          const { operationId } = await dispatch('switch-packs', { packs: ['gis-pack-terrain-hydro'] })
          await waitFor(async () => (await (await fetch(url)).text()) === 'held')
          const timerCount = refreshTimers().length
          writeFileSync(released, '')
          await waitFor(() => refreshTimers().length > timerCount)
          assert.equal(readFileSync(snapshot, 'utf8'), initial)
          rmSync(blocked)
          await (await fetch(url + '/release')).text()
          const status = () => dispatch('operation-status', { operationId })
          await waitFor(async () => !['freezing', 'stopping', 'switching', 'starting'].includes((await status()).state))
          assert.deepEqual(await status(), { operationId, state: 'manual-recovery-required', reason: 'CHECK_PREVIOUS_CLEANUP' })
          const journal = JSON.parse(readFileSync(join(dir, 'pack-switch.json'), 'utf8'))
          assert.deepEqual(journal.cleanup, { previous: 'uncertain', target: 'not-started', rollback: 'not-started' })
        }
        assert.equal(existsSync(snapshot), false)
        assert.equal(existsSync(join(dir, '.oci-engine.json')), false)
        assert.equal(readFileSync(join(workspace, 'launches'), 'utf8'), packs[0] + '\n')
        const state = await dispatch('status')
        assert.deepEqual(state.running, [])
        assert.deepEqual(state.cleanupFailed, ['map'])
        assert.deepEqual(state.instances[0].packs, packs)
        const logs = join(dir, 'logs')
        const log = JSON.parse(readFileSync(join(logs, readdirSync(logs)[0]), 'utf8'))
        assert.deepEqual(log.failures, ['OCI_PROBE_CLEANUP_FAILED'])
        assert.equal(log.events.at(-1), 'cleanup-failed')
        await assert.rejects(close(), { code: 'CHECK_CLEANUP_LOG' })
      } finally {
        writeFileSync(released, '')
        await close().catch(error => {
          if (error.code !== 'CHECK_CLEANUP_LOG') throw error
        })
      }
    })
}

test('a PyQGIS render and Mode A viewer prerequisites produce independent Doctor results', () => {
  function probe(render, xpra = 'xpra v6.4') {
    return doctor('native', '/', 0, {
      os: 'linux', arch: 'x64', node: '24.18.0', free: () => 0, python: () => '/usr/bin/python3',
      run(program, ...args) {
        if (program === '/usr/bin/bwrap' && args.includes('--unshare-all')) {
          if (!args.includes('offscreen')) return 'gis-hardware-ok'
          assert.deepEqual(args.slice(-5, -1), ['/usr/bin/python3', '-I', '-B', '-c'])
          assert.match(args.at(-1), /job\.renderedImage\(\)/u)
          return render
        }
        if (program === 'xpra') return xpra
        return 'ok'
      },
    }, true, { packs: ['gis-pack-qgis'] })
  }
  const viewerOnly = probe('QGIS 3.44')
  assert.deepEqual(viewerOnly.qgis, { backgroundRender: 'unavailable', modeAViewer: 'prerequisites-met' })
  assert.equal(viewerOnly.capabilities.qgis_cartography.reason.code, 'QGIS_RUNTIME_UNAVAILABLE')
  const renderOnly = probe('gis-pyqgis-render-ok', null)
  assert.deepEqual(renderOnly.qgis, { backgroundRender: 'ready', modeAViewer: 'unavailable' })
  assert.equal(renderOnly.capabilities.qgis_cartography.reason.code, 'QGIS_VIEWER_UNAVAILABLE')
  assert.equal(renderOnly.ready, true)
  const both = probe('gis-pyqgis-render-ok')
  assert.equal(both.capabilities.qgis_cartography.status, 'ready')
  assert.equal(Object.keys(both.capabilities).length, 6)
  assert.ok(Buffer.byteLength(JSON.stringify(both)) + 1 <= 64 * 1024)
})

test('Windows cleanup cannot confirm the tree after the Host exits before readiness', async t => {
  const { launch } = setup(t, 'process.exit(1)')
  const host = launch('early')
  await assert.rejects(host.ready, { code: 'DSH_EXITED' })
  await host.exit
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    await assert.rejects(host.stop(), { code: 'CHECK_CLEANUP_LOG' })
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

test('only launch of an installed developer pack with a fresh grant supplies Host extension storage', {
  skip: process.platform === 'win32',
}, async t => {
  const { root, release, domain, launch } = setup(t, `
    import { readFileSync, writeFileSync } from 'node:fs'
    const patch = readFileSync(process.argv[process.argv.indexOf('--patch') + 1], 'utf8')
    const storage = patch.match(/  config: (.+)/)[1]
    if (process.env.GIS_TRUSTED_DEV_EXTENSIONS) process.exit(1)
    writeFileSync('storage.json', storage)
    console.log('dsh web: http://127.0.0.1:3210/?token=local')
    process.stdin.ref()
  `, true)
  environment(t, { GIS_TRUSTED_DEV_EXTENSIONS: '{"forged":true}' })
  const packs = ['gis-pack-geoai-dev']
  const dir = join(root, 'dev')
  mkdirSync(dir, { mode: 0o700 })
  assert.equal(prepare(release, packs, true, domain, undefined, dir).devExtensions, undefined)
  assert.throws(() => launch('dev', packs), { code: 'DEVELOPER_GRANT_REQUIRED' })
  assert.equal(existsSync(join(dir, 'dev-extensions')), false)

  let previous
  for (let launchCount = 0; launchCount < 2; launchCount++) {
    const host = launch('dev', packs, true)
    try {
      await host.ready
      const storage = JSON.parse(readFileSync(join(dir, 'workspace', 'storage.json'), 'utf8'))
      assert.equal(dirname(storage.root), dir)
      assert.equal(dirname(storage.extensions.storeRoot), storage.root)
      assert.equal(dirname(storage.keyDirectory), storage.root)
      if (previous) assert.deepEqual(storage, previous)
      previous = storage
    } finally { await host.stop() }
  }
})

test('supervisor refuses aliased roots, ambiguous read paths and invalid deployment values', t => {
  const { root, launch } = setup(t)
  const dir = join(root, 'alias')
  mkdirSync(join(dir, 'assets'), { recursive: true })
  symlinkSync(join(dir, 'assets'), join(dir, 'asset-imports'), 'junction')
  assert.throws(() => launch('alias'), /UNSAFE_DIRECTORY/)
  assert.throws(() => launch('two' + delimiter + 'roots'), /UNSAFE_DIRECTORY/)
  environment(t, { GIS_QGIS_PROCESSING_SHA256: 'x'.repeat(64) })
  assert.throws(() => launch('bad'), /INVALID_QGIS_DIGEST/)
  process.env.GIS_QGIS_PROCESSING_SHA256 = 'a'.repeat(64)
  environment(t, { GIS_SCIENTIFIC_MEMORY_TIER_GIB: '12' })
  assert.throws(() => launch('bad'), /INVALID_SCIENTIFIC_MEMORY_TIER/)
})

test('the launch generation and authenticated busy reply keep admission open; a forged reply cannot freeze', async t => {
  const { root, launch } = setup(t, switchHost)
  const host = launch('signed')
  try {
    const { url } = await host.ready
    const workspace = join(root, 'signed', 'workspace')
    writeFileSync(join(workspace, 'busy'), '')
    assert.equal(await host.freeze(randomUUID(), 1000), 'busy')
    assert.equal(await (await fetch(url)).text(), 'open')
    rmSync(join(workspace, 'busy'))
    writeFileSync(join(workspace, 'forge'), '')
    await assert.rejects(host.freeze(randomUUID(), 150), { code: 'FREEZE_UNCONFIRMED' })
  } finally { await host.stop() }
})

test('failed session revocation still terminates the child and prevents a verified stop', async t => {
  const { root, release, domain } = setup(t, switchHost)
  let attempts = 0
  const host = supervise({
    dir: root, release, domain, authorize: false, defaultModel: 'deepseek-flash', minBytes: 2 ** 30,
    config: { mode: 'native', engine: 'docker', packs: ['gis-pack-vector-data'] },
    session: { token: 'b'.repeat(43), async revoke() { attempts++; throw new Error('revocation unavailable') } },
    url: 'http://127.0.0.1:1', graceMs: 200, readyMs: 5000,
  })
  const { url } = await host.ready
  await assert.rejects(host.stop(), { code: 'CHECK_CLEANUP_LOG' })
  await assert.rejects(host.stop(), { code: 'CHECK_CLEANUP_LOG' })
  await host.exit
  assert.equal(attempts, 1)
  await assert.rejects(fetch(url, { signal: AbortSignal.timeout(1000) }))
})
