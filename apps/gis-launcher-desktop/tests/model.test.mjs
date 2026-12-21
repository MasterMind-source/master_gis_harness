/** Offline checks of the renderer and the typed Tauri invocation. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { authorize, developerNotice, doctorCard, groups, invalid, onboardingStep, packDetails,
  restartNotice, send, usageCard } from '../src/model.ts'

const developer = 'gis-pack-geoai-dev'
const flagship = 'gis-pack-workbench-all'
const options = [
  { id: 'gis-pack-vector-data', kind: 'core', requiresSeparateAuthorization: false },
  { id: 'gis-pack-cartography-pro', kind: 'core', requiresSeparateAuthorization: false },
  { id: 'gis-pack-qgis', kind: 'extension', requiresSeparateAuthorization: false },
  { id: 'gis-pack-cartography', kind: 'alias', requiresSeparateAuthorization: false },
  { id: 'gis-pack-future', kind: 'scenario', requiresSeparateAuthorization: false },
  { id: developer, kind: 'extension', requiresSeparateAuthorization: true },
  { id: flagship, kind: 'flagship', requiresSeparateAuthorization: false },
]

test('renderer admits new manifest choices and forbids flagship development', async () => {
  assert.deepEqual(groups(options).flatMap(group => group.packs.map(pack => pack.id)).sort(), options.map(pack => pack.id).sort())
  assert.equal(invalid(['gis-pack-vector-data', 'gis-pack-future'], options), null)
  assert.equal(invalid(['gis-pack-qgis', 'gis-pack-cartography'], options), null)
  assert.deepEqual(groups(options).find(group => group.title === '兼容选项')?.packs.map(pack => pack.label), ['地图制图（兼容）'])
  assert.equal(invalid(['gis-pack-rogue'], options), 'INVALID_SETTINGS')
  assert.equal(invalid([], options), 'INVALID_SETTINGS')
  await assert.rejects(authorize('start', { packs: [flagship, developer] }, options, assert.fail), /DEVELOPER_GRANT_REQUIRED/)
  assert.equal((await authorize('start', { id: 'a', packs: [flagship] }, options, assert.fail)).authorizeGeoaiDev, false)
})

test('verify and start ask separately and cancellation issues no grant', async () => {
  const instance = { id: 'a', packs: [developer] }
  let prompts = 0
  const confirm = async () => ++prompts === 1
  assert.deepEqual(await authorize('verify', instance, options, confirm), { action: 'verify', id: 'a', authorizeGeoaiDev: true })
  assert.equal(await authorize('start', instance, options, confirm), null)
  assert.equal(prompts, 2)
  assert.ok(!('authorizeGeoaiDev' in instance))
})

test('missing token aggregates are distinct from zero, pending charges and disabled limits', () => {
  const usage = { requests: 4, budgetCap: null, committed: 9, pending: 1, failed: false, overruns: 0 }
  const card = usageCard(usage)
  assert.deepEqual(card.metrics, { 请求: '4', 提示: '未上报', 生成: '未上报', '总 Token': '未上报' })
  assert.match(card.budget, /未设上限/)
  assert.deepEqual(card.warnings, ['1 笔待结算'])
  const full = usageCard({ ...usage, budgetCap: 9, failed: true, overruns: 1, promptTokens: 7, completionTokens: 0 })
  assert.equal(full.metrics['总 Token'], '7')
  assert.equal(full.metrics.生成, '0')
  assert.equal(full.warnings.length, 4)
  assert.equal(usageCard({ ...usage, totalTokens: 22 }).metrics['总 Token'], '22')
})

test('doctor respects platform, mode and chosen engine even with another ready runtime', () => {
  const report = { os: 'win32', mode: 'oci', node: '24.18', arch: 'x64', freeBytes: 2 ** 30, ready: false,
    engines: [], checks: [{ name: 'wsl2', ok: false }, { name: 'keyring', ok: false }] }
  const win = doctorCard(report, 'docker')
  assert.match(win.actions.join(), /WSL2.*DPAPI.*Docker Desktop/)
  const mac = { ...report, os: 'darwin', engines: [{ engine: 'docker', installed: true, ready: true }] }
  assert.match(doctorCard({ ...mac, checks: [report.checks[1]] }, 'docker').actions.join(), /钥匙串/)
  assert.equal(doctorCard({ ...mac, checks: [], ready: true }, 'podman').ready, false)
  assert.equal(doctorCard({ ...mac, checks: [], ready: true }, 'docker').ready, true)
  const linux = doctorCard({ ...report, os: 'linux', mode: 'native', checks: [{ name: 'gdal', ok: false }] }, 'docker')
  assert.deepEqual(linux.actions, ['为 /usr/bin/python3 安装 GDAL 绑定与栅格驱动'])
})

test('doctor displays copyable fixes for optional failures without blocking launch readiness', () => {
  const command = { platform: 'linux', label: 'Fedora', command: 'sudo dnf install gdal' }
  const report = { os: 'linux', mode: 'native', node: '24.18', arch: 'x64', freeBytes: 2 ** 30, ready: true,
    engines: [], checks: [{ name: 'gdal_translate', ok: false, required: false, remediation: [command] }] }
  const card = doctorCard(report, 'docker')
  assert.equal(card.ready, true)
  assert.equal(card.degraded, true)
  assert.equal(card.issues[0].required, false)
  assert.deepEqual(card.issues[0].remediation, [command])
})

test('first-run setup advances through policy, host credential probe, workspace and scenario', () => {
  const first = { packOptions: [] }
  const configured = { packOptions: options }
  const policy = { model: 'flash', fields: { directory: '/signed/version', rates: { flash: { context: 100, input: 1, output: 2 } },
    budgetCap: 300 } }
  const probe = { credential: true, rate: true, connected: null }
  assert.equal(onboardingStep(first), 'policy')
  assert.equal(onboardingStep(first, { policy }), 'model')
  assert.equal(onboardingStep(configured, { policy, configured: true }), 'model')
  assert.equal(onboardingStep(configured, { policy, probe }), 'model')
  assert.equal(onboardingStep(configured, { policy, probe, modelComplete: true }), 'workspace')
  const workspace = { id: 'city', mode: 'native', engine: 'docker' }
  assert.equal(onboardingStep(configured, { policy, probe, modelComplete: true, workspace }), 'scenario')
  assert.equal(onboardingStep(configured), null)
})

test('all six signed scenarios describe their lib dependencies and keep developer grants separate', () => {
  const root = new URL('../../../packages/gis/bundle-manifest/packs/', import.meta.url)
  const { domains } = JSON.parse(readFileSync(new URL('../../../lib/index.json', import.meta.url), 'utf8'))
  const ids = ['accessibility', 'aerial-reconstruction', 'change-detection', 'parcel-map', 'survey-model', 'watershed-map']
  for (const suffix of ids) {
    const id = 'gis-pack-scenario-' + suffix
    const manifest = JSON.parse(readFileSync(new URL(id + '.pack.json', root), 'utf8'))
    const details = packDetails({ id, kind: 'scenario', requiresSeparateAuthorization: false })
    assert.ok(details.task)
    assert.match(details.library, /lib\//u)
    assert.deepEqual(details.packs, manifest.packs)
    for (const domain of details.domains) assert.ok(domains.some(entry => entry.id === domain && manifest.packs.includes(entry.packId)))
    assert.equal(details.authorization, undefined)
  }
  assert.match(developerNotice, /GeoAI.*插件创建.*--include-dev.*单独授权.*dev-auth/u)
  assert.equal(packDetails(options.find(option => option.id === developer)).authorization, developerNotice)
})

test('policy changes require a launcher restart distinct from restarting an instance', () => {
  assert.equal(restartNotice({}), '')
  assert.equal(restartNotice({ fullLauncherRestartRequired: false }), '')
  assert.match(restartNotice({ fullLauncherRestartRequired: true }), /policy\.json.*整个启动器.*单独重启实例不足.*原预算/u)
})

test('setup sends only policy fields and explicit redacted probe requests over launcher IPC', async t => {
  const calls = []
  globalThis.window = { __TAURI__: { core: { invoke: async (name, { request }) => {
    assert.equal(name, 'launcher')
    calls.push(request)
    if (request.action === 'configure') return { configured: true }
    return { credential: true, rate: true, connected: request.live ? true : null }
  } } } }
  t.after(() => { delete globalThis.window })
  const policy = { directory: '/signed/version', rates: { flash: { context: 100, input: 1, output: 2 } }, budgetCap: 300 }
  assert.deepEqual(await send({ action: 'configure', policy }), { configured: true })
  assert.deepEqual(await send({ action: 'probe', model: 'flash', live: false }), { credential: true, rate: true, connected: null })
  assert.deepEqual(await send({ action: 'probe', model: 'flash', live: true }), { credential: true, rate: true, connected: true })
  assert.deepEqual(calls, [{ action: 'configure', policy }, { action: 'probe', model: 'flash', live: false },
    { action: 'probe', model: 'flash', live: true }])
})

test('renderer invokes a single Tauri command and propagates core refusals', async t => {
  globalThis.window = { __TAURI__: { core: { invoke: async (name, args) => {
    assert.equal(name, 'launcher')
    assert.deepEqual(args, { request: { action: 'stop', id: 'a' } })
    throw 'NOT_RUNNING'
  } } } }
  t.after(() => { delete globalThis.window })
  await assert.rejects(send({ action: 'stop', id: 'a' }), err => err === 'NOT_RUNNING')
})
