/** Offline checks of the renderer and the typed Tauri invocation. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { authorize, credentialCard, developerNotice, doctorBlocker, doctorCard, formatUsd, groups, initialPolicy, installStatus, invalid, launcherLocale,
  launcherMessage, nextWorkspaceId, automaticPolicy, scenarioCard, shortcuts,
  operationCard, packDetails, parseUsd, policyCard, policyFields, policyUpdate, pollOperation, pollSnapshot, previewCard, rateDefaults,
  refreshSnapshot, releaseOption, restartNotice, send, startPlan, statusPollMs, usageCard } from '../src/model.ts'

const developer = 'gis-pack-geoai-dev'
const flagship = 'gis-pack-workbench-all'
const firstRelease = { candidateId: 'release-1111111111111111-1', digest: 'a'.repeat(64), version: '1', source: 'resources' }
const secondRelease = { candidateId: 'release-2222222222222222-2', digest: 'b'.repeat(64), version: null, source: 'sibling' }
const flash = 'deepseek-flash'
const flashRate = { context: 1_048_576, input: 140, output: 280 }
const offlinePricing = { schemaVersion: 1, version: 1, currency: 'USD', rates: { [flash]: flashRate } }
const setupSnapshot = { releaseCandidates: [firstRelease, secondRelease], usage: { offlinePricing } }
const draft = { release: secondRelease.candidateId, model: flash, rate: flashRate, budgetCap: null, confirmed: false }
const options = [
  { id: 'gis-pack-vector-data', kind: 'core', requiresSeparateAuthorization: false },
  { id: 'gis-pack-cartography-pro', kind: 'core', requiresSeparateAuthorization: false },
  { id: 'gis-pack-qgis', kind: 'extension', requiresSeparateAuthorization: false },
  { id: 'gis-pack-cartography', kind: 'alias', requiresSeparateAuthorization: false },
  { id: 'gis-pack-future', kind: 'scenario', requiresSeparateAuthorization: false },
  { id: developer, kind: 'extension', requiresSeparateAuthorization: true },
  { id: flagship, kind: 'flagship', requiresSeparateAuthorization: false },
]
const baseDoctor = { schemaVersion: 2, node: '24.18', arch: 'x64', freeBytes: 2 ** 30, degraded: false, capabilities: {} }
const baseStatus = { selected: null, instances: [], running: [], cleanupFailed: [], usage: { offlinePricing } }

function mockLauncher(t, reply) {
  const calls = []
  globalThis.window = { __TAURI__: { core: { invoke: async (name, { request }) => {
    assert.equal(name, 'launcher')
    calls.push(request)
    return reply(request)
  } } } }
  t.after(() => { delete globalThis.window })
  return calls
}

test('developer recovery authorizes the saved selection without saving a failed target, including after restart', async t => {
  const saved = { id: 'maps', mode: 'oci', engine: 'docker', packs: [developer] }
  const original = structuredClone(saved)
  const target = { id: 'maps', mode: 'native', engine: 'podman', packs: ['gis-pack-vector-data'] }
  const operation = { state: 'manual-recovery-required', reason: 'DEVELOPER_GRANT_REQUIRED' }
  const calls = mockLauncher(t, () => ({}))
  for (const [plan, recovery] of [[startPlan(saved, target, operation), true], [startPlan(saved, saved), false]]) {
    assert.deepEqual(plan, { row: original, save: false, recovery })
    const count = calls.length
    assert.equal(await authorize('start', plan.row, options, async () => false), null)
    assert.equal(calls.length, count)
    await send(await authorize('start', plan.row, options, async () => true))
    assert.deepEqual(saved, original)
  }
  assert.deepEqual(calls, Array(2).fill({ action: 'start', id: 'maps', authorizeGeoaiDev: true }))
  assert.equal(startPlan(saved, target).save, true)
  assert.equal(startPlan(target, saved, operation), null)
  assert.equal(startPlan(saved, target, { ...operation, reason: 'CHECK_TARGET_CLEANUP' }), null)
})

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
  const report = { ...baseDoctor, os: 'win32', mode: 'oci', ready: false,
    engines: [], checks: [{ name: 'wsl2', ok: false }, { name: 'keyring', ok: false }] }
  const win = doctorCard(report, 'docker')
  assert.equal(win.status, 'blocked')
  assert.match(win.actions.join(), /WSL2.*Windows 凭据管理器.*安装 Docker Desktop/)
  const mac = { ...report, os: 'darwin', engines: [{ engine: 'docker', installed: true, ready: true }] }
  assert.match(doctorCard({ ...mac, checks: [report.checks[1]] }, 'docker').actions.join(), /钥匙串/)
  assert.equal(doctorCard({ ...mac, checks: [], ready: true }, 'podman').ready, false)
  assert.equal(doctorCard({ ...mac, checks: [], ready: true }, 'docker').ready, true)
  const linux = doctorCard({ ...report, os: 'linux', mode: 'native', checks: [{ name: 'gdal', ok: false }] }, 'docker')
  assert.match(linux.actions.join(), /系统 Python.*GDAL/u)
})

test('doctor displays copyable fixes for optional failures without blocking launch readiness', () => {
  const command = { platform: 'linux', label: 'Fedora', command: 'sudo dnf install gdal' }
  const report = { ...baseDoctor, os: 'linux', mode: 'native', ready: true,
    capabilities: { qgis_cartography: { status: 'degraded', reason: { code: 'QGIS_VIEWER_UNAVAILABLE' } },
      geoai_gpu: { status: 'blocked', reason: { code: 'GPU_WORKER_UNAVAILABLE' } },
      core_vector_table: { status: 'ready', reason: { code: 'READY' } } },
    engines: [], checks: [{ name: 'gdal_translate', ok: false, required: false, remediation: [command] }] }
  const card = doctorCard(report, 'docker')
  assert.equal(card.ready, true)
  assert.equal(card.degraded, true)
  assert.equal(card.status, 'degraded')
  assert.equal(card.statusLabel, '功能受限')
  assert.equal(card.tone, 'warn')
  assert.deepEqual(card.capabilities.map(({ statusLabel, tone }) => [statusLabel, tone]), [
    ['功能受限', 'warn'], ['未就绪', 'danger'], ['就绪', 'ok'],
  ])
  assert.deepEqual(card.checks, [{ name: 'gdal_translate', label: '可选', tone: 'warn' }])
  assert.match(card.capabilities[0].remediation, /安装 Xpra 和 HTML5 客户端/u)
  assert.match(card.capabilities[1].remediation, /OCI.*CUDA/u)
  assert.equal(card.capabilities[2].remediation, '')
  const english = doctorCard(report, 'docker', 'en')
  assert.equal(english.statusLabel, 'Limited functionality')
  assert.deepEqual(english.capabilities.map(({ statusLabel }) => statusLabel), ['Limited functionality', 'Not ready', 'Ready'])
  assert.match(english.capabilities[0].remediation, /Install Xpra and its HTML5 client/u)
  assert.match(english.capabilities[1].remediation, /Select OCI.*verify CUDA/u)
  assert.deepEqual(english.issues[0].remediation, [command])
  assert.doesNotMatch(JSON.stringify([card, english]), /QGIS_VIEWER_UNAVAILABLE|GPU_WORKER_UNAVAILABLE/u)
  assert.equal(card.issues[0].required, false)
  assert.deepEqual(card.issues[0].remediation, [command])
  assert.equal(doctorCard({ ...report, capabilities: {}, checks: [] }, 'docker').status, 'ready')
})

test('Doctor localizes advisory hints in detail while leaving a healthy launch available', () => {
  const report = { ...baseDoctor, os: 'linux', mode: 'native', ready: true, checks: [], engines: [], capabilities: {}, hints: [
    { code: 'FAKE_IP_PROXY_DETECTED' },
    { code: 'RESOURCE_BROKER_CAPACITY', available: { cpuThreads: 2, ramMiB: 512 },
      total: { cpuThreads: 4, ramMiB: 1024 }, staleLeases: 1 },
  ] }
  for (const [locale, proxy, capacity, stale] of [
    ['en', /Suspected proxy synthetic address.*Stop retrying/u, /2\/4 CPU threads and 512\/1,024 MiB/u, /stale leases \(1\)/u],
    ['zh', /疑似代理合成地址.*停止重试/u, /2\/4 个 CPU 线程、512\/1,024 MiB/u, /陈旧租约数为 1/u],
  ]) {
    const card = doctorCard(report, 'docker', locale)
    assert.match(card.detail, proxy)
    assert.match(card.detail, capacity)
    assert.match(card.detail, stale)
    assert.deepEqual({ ...card, detail: undefined }, {
      ...doctorCard({ ...report, hints: undefined }, 'docker', locale), detail: undefined,
    })
    assert.equal(card.status, 'ready')
  }
})

const brokerRow = { id: 'maps', mode: 'native', engine: 'docker', packs: ['gis-pack-scenario-parcel-map'] }
const brokerDoctor = { ...baseDoctor, os: 'linux', mode: brokerRow.mode, ready: true, engines: [], checks: [] }
const brokerSummary = {
  status: 'ready', availableRamMiB: 2048, lockedRamMiB: 4096, totalRamMiB: 6144,
  active: 2, quarantined: 0, stale: 1, orphaned: 1,
}

test('Broker exhaustion blocks launch with the same localized explanation as a launch refusal', () => {
  const privateDetail = '/private/broker.sqlite fixture-token'
  for (const [code, status, quarantined, en, zh] of [
    ['BROKER_QUARANTINED', 'quarantine_blocked', 2, /quarantined leases are holding capacity/u, /隔离租约仍占用容量/u],
    ['BROKER_EXHAUSTED', 'busy', 0, /Wait for active work to release capacity/u, /等待运行中的任务释放容量/u],
  ]) {
    for (const [locale, explanation] of [['en', en], ['zh', zh]]) {
      const refusal = launcherMessage(code, locale)
      assert.match(refusal, explanation)
      assert.doesNotMatch(launcherMessage(new Error(privateDetail), locale), /private|fixture-token/u)
      for (const source of [
        { capabilities: { core_vector_table: {
          status: 'blocked', reason: { code, message: privateDetail }, remediation: privateDetail,
        } } },
        { broker: { ...brokerSummary, status, availableRamMiB: null, quarantined } },
      ]) {
        const card = doctorCard({ ...brokerDoctor, ...source }, brokerRow.engine, locale)
        const blocker = doctorBlocker(card, brokerRow, undefined, locale)
        assert.equal(card.status, 'blocked')
        assert.equal(blocker.kind, 'details')
        assert.equal(blocker.text, refusal)
        assert.doesNotMatch(JSON.stringify(card), /private|fixture-token/u)
      }
    }
  }
})

test('Doctor reports Broker RAM and lease counts without blocking for stale or orphaned leases when RAM is available', () => {
  const hint = { code: 'RESOURCE_BROKER_CAPACITY', available: { cpuThreads: 2, ramMiB: 2048 },
    total: { cpuThreads: 4, ramMiB: 6144 }, staleLeases: 2 }
  const card = doctorCard({ ...brokerDoctor, broker: brokerSummary, hints: [hint] }, brokerRow.engine, 'en')
  assert.equal(doctorBlocker(card, brokerRow, undefined, 'en'), undefined)
  assert.match(card.detail, /2\/4 CPU threads/u)
  assert.doesNotMatch(card.detail, /stale leases \(2\)/u)
  assert.equal(card.broker.statusLabel, 'Ready')
  assert.deepEqual(Object.fromEntries(card.broker.metrics), {
    'Available RAM': '2,048 MiB', 'Locked RAM': '4,096 MiB', 'Total RAM': '6,144 MiB',
    'Active leases': '2', 'Quarantined leases': '0', 'Stale leases': '1', 'Orphaned leases': '1',
  })
  assert.match(card.broker.recovery.instruction, /offline lease recovery.*broker-cli\.ts/u)
  assert.equal(card.broker.recovery.guide, 'docs/gis/operations.zh.md#recover-broker-leases')
  assert.equal(card.broker.recovery.command, 'pnpm --filter @deepseek-ai/dsh-gis-sandbox-runner run broker inspect --db "<BROKER_DB>" --json')
})

test('Doctor distinguishes an uninitialized Broker from a read error and from an absent report', () => {
  const unread = { availableRamMiB: null, lockedRamMiB: null, totalRamMiB: null, active: null,
    quarantined: null, stale: null, orphaned: null }
  const reports = [
    [{ ...unread, status: 'uninitialized', lockedRamMiB: 0, active: 0, quarantined: 0, stale: 0, orphaned: 0 }, '未初始化', '0 MiB', '0'],
    [{ ...unread, status: 'read_error' }, '无法读取资源代理状态', '未上报', '未上报'],
    [{ ...unread, status: null, totalRamMiB: undefined }, '状态未上报', '未上报', '未上报'],
  ]
  for (const [broker, label, locked, active] of reports) {
    const card = doctorCard({ ...brokerDoctor, broker }, brokerRow.engine)
    assert.equal(card.broker.statusLabel, label)
    const metrics = Object.fromEntries(card.broker.metrics)
    assert.equal(metrics.可用内存, '未上报')
    assert.equal(metrics.锁定内存, locked)
    assert.equal(metrics.活动租约, active)
    assert.equal(Object.hasOwn(metrics, '总内存'), false)
    assert.equal(doctorBlocker(card, brokerRow, undefined), undefined)
  }
  assert.equal(doctorCard({ ...brokerDoctor, broker: null }, brokerRow.engine).broker, undefined)
})

test('required runtime fixes block readiness while optional Xpra loss permits workbench launch', () => {
  const xpra = { name: 'xpra', ok: false, required: false }
  const runtime = { ...baseDoctor, os: 'linux', mode: 'native', ready: true, engines: [], checks: [xpra] }
  for (const [locale, optionalHint, requiredHint] of [
    ['zh', /QGIS 交互窗口.*Xpra/u, /安装 bubblewrap.*用户命名空间/u],
    ['en', /Install Xpra for interactive QGIS windows/u, /Install bubblewrap.*user namespaces/u],
  ]) {
    const limited = doctorCard(runtime, 'docker', locale)
    assert.equal(limited.status, 'degraded')
    assert.equal(limited.ready, true)
    assert.equal(limited.issues.length, 1)
    assert.equal(limited.issues[0].required, false)
    assert.match(limited.issues[0].hint, optionalHint)

    const blocked = doctorCard({ ...runtime, checks: [xpra, { name: 'bwrap', ok: false, required: true },
      { name: 'gdal', ok: true, required: true }] }, 'docker', locale)
    assert.equal(blocked.status, 'blocked')
    assert.equal(blocked.tone, 'danger')
    assert.equal(blocked.ready, false)
    assert.deepEqual(blocked.checks.slice(1).map(({ label, tone }) => [label, tone]), locale === 'en'
      ? [['Failed', 'danger'], ['Passed', 'ok']]
      : [['失败', 'danger'], ['通过', 'ok']])
    const required = blocked.issues.filter(issue => issue.required)
    assert.equal(required.length, 1)
    assert.match(required[0].hint, requiredHint)
  }
})

test('a failed environment check keeps launch blocked until a passing check', () => {
  const row = { id: 'maps', mode: 'native', engine: 'docker', packs: ['gis-pack-scenario-parcel-map'] }
  const report = { ...baseDoctor, os: 'linux', mode: row.mode, ready: true, engines: [], checks: [] }
  const blocked = { ...report, capabilities: { core_vector_table: {
    status: 'blocked', reason: { code: 'CORE_RUNTIME_UNAVAILABLE' },
  } } }
  const failure = { error: 'CHECK_INSTANCE_DOCTOR_SNAPSHOT' }
  for (const [locale, failureText, retry] of [
    ['zh', /环境体检失败。无法保存实例的环境体检结果/u, '重试环境体检'],
    ['en', /The environment check failed\. Could not save the instance environment check/u, 'Retry environment check'],
  ]) {
    assert.equal(doctorBlocker(undefined, row, undefined, locale).kind, 'retry')
    const blockedCard = doctorCard(blocked, row.engine, locale)
    assert.equal(blockedCard.ready, true)
    assert.equal(doctorBlocker(blockedCard, row, undefined, locale)?.kind, 'details')

    const retryBlocker = doctorBlocker(undefined, row, failure, locale)
    assert.equal(retryBlocker.kind, 'retry')
    assert.match(retryBlocker.text, failureText)
    assert.equal(retryBlocker.action, retry)

    const passingCard = doctorCard(report, row.engine, locale)
    assert.equal(doctorBlocker(passingCard, row, undefined, locale), undefined)
  }
})

test('workspace IDs describe one pack and choose the first free numeric suffix', () => {
  const parcel = ['gis-pack-scenario-parcel-map']
  const used = ['map-parcel-map-4', 'map-parcel-map-2', 'map-parcel-map', 'workspace', 'workspace-3'].map(id => ({ id }))
  assert.equal(nextWorkspaceId(parcel, []), 'map-parcel-map')
  assert.equal(nextWorkspaceId(parcel, used), 'map-parcel-map-3')
  assert.equal(nextWorkspaceId(['gis-pack-vector-data'], used), 'map-vector-data')
  assert.equal(nextWorkspaceId([...parcel, 'gis-pack-qgis'], used), 'workspace-2')
  assert.equal(nextWorkspaceId([], []), 'workspace')
  assert.equal(nextWorkspaceId(['../unportable'], []), 'workspace')
  const longSlug = 'a'.repeat(47) + '-data'
  const longBase = 'map-' + 'a'.repeat(47)
  assert.equal(nextWorkspaceId(['gis-pack-' + longSlug], [{ id: longBase }]), longBase + '-2')
})

test('automatic setup uses only one verified installation with a supported offline rate and no active packs', () => {
  const first = { ...baseStatus, releaseCandidates: [firstRelease], packOptions: [] }
  assert.deepEqual(automaticPolicy(first), { candidateId: firstRelease.candidateId,
    rates: { [flash]: flashRate }, budgetCap: 3_000_000_000 })
  for (const change of [{ releaseCandidates: [] }, { ...setupSnapshot }, { packOptions: options },
    { usage: { ...first.usage, fullLauncherRestartRequired: true } }, { usage: {} },
    { usage: { offlinePricing: { ...offlinePricing, currency: 'EUR' } } }]) {
    assert.equal(automaticPolicy({ ...first, ...change }), undefined)
  }
  assert.throws(() => automaticPolicy({ ...first, usage: { offlinePricing: { ...offlinePricing,
    rates: { [flash]: { ...flashRate, input: 0 } } } } }), /INVALID_UNITS/u)
})

test('signed shortcuts keep parcel mapping first and share the dock labels and themes', () => {
  const choices = ['survey-model', 'change-detection', 'accessibility', 'parcel-map', 'watershed-map']
    .map(name => ({ id: 'gis-pack-scenario-' + name, kind: 'scenario', requiresSeparateAuthorization: false }))
  const list = shortcuts(choices)
  assert.deepEqual(list, [choices[3], choices[4], choices[1], choices[2]])
  assert.equal(scenarioCard(list[0]).title, '地块制图')
  assert.equal(scenarioCard(list[0], 'en').title, 'Parcel mapping')
  assert.deepEqual(scenarioCard(list[0]).tags, ['矢量', '制图'])
  assert.deepEqual(scenarioCard(list[0], 'en').tags, ['Vector', 'Cartography'])
  assert.equal(new Set(list.map(option => scenarioCard(option).theme)).size, list.length)
  assert.deepEqual(shortcuts(options.slice(0, 2)), options.slice(0, 2))
})

test('master_gis has a launch dock and four settings tabs in a separate dialog', () => {
  const html = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8')
  assert.match(html, /<title>master_gis<\/title>/u)
  assert.match(html, /class="dock".*id="pack-select".*启动 master_gis.*停止 master_gis/su)
  assert.equal(html.match(/role="tab"/gu).length, 4)
  assert.match(html, /<dialog id="advanced-settings".*id="packs".*id="health".*id="usage".*id="settings"/su)
  assert.doesNotMatch(html, /GIS Launcher|GIS 工作台|data:image|https?:/u)
})

test('first-run inventory exposes one verified release ID to the budget form', async t => {
  const calls = mockLauncher(t, () => ({ ...baseStatus, packOptions: [], releaseCandidates: [
    { ...firstRelease, candidateId: '/unverified/release' },
    { ...firstRelease, digest: 'not-a-digest' },
    secondRelease,
  ] }))
  const snapshot = await refreshSnapshot()
  assert.equal(automaticPolicy(snapshot).candidateId, secondRelease.candidateId)
  const [option, ...rest] = snapshot.releaseCandidates.map(candidate => releaseOption(candidate))
  assert.deepEqual(rest, [])
  assert.equal(option.value, secondRelease.candidateId)
  assert.equal(initialPolicy(snapshot, { ...draft, release: option.value }).candidateId, secondRelease.candidateId)
  assert.deepEqual(calls, [{ action: 'list' }])
})

test('budget confirmation records exact USD amounts and preserves no limit and zero as distinct choices', () => {
  for (const [entered, units] of [['3.00', 3_000_000_000], [' 12.345678901 ', 12_345_678_901], ['.01', 10_000_000],
    ['0.000000001', 1], ['0', 0], ['9007199.254740991', Number.MAX_SAFE_INTEGER]]) {
    assert.equal(parseUsd(entered, 9), units)
    assert.equal(parseUsd(formatUsd(units, 9), 9), units)
    assert.equal(initialPolicy(setupSnapshot, { ...draft, budgetCap: units }).budgetCap, units)
  }
  assert.equal(initialPolicy(setupSnapshot, draft).budgetCap, null)
  for (const amount of ['', '.', '$3.00', '3 USD', '1,000.00', '-1', '+1', '1e2', '0.0000000001', '9007199.254740992']) {
    assert.throws(() => parseUsd(amount, 9), /INVALID_USD_AMOUNT/u, amount)
  }
})

test('onboarding requires a candidate ID from the latest inventory and sends only that binding', () => {
  assert.throws(() => initialPolicy(setupSnapshot, { ...draft, release: '' }), /RELEASE_SELECTION_REQUIRED/u)
  assert.throws(() => initialPolicy({ ...setupSnapshot, releaseCandidates: [] }, draft), /RELEASE_SELECTION_REQUIRED/u)
  for (const release of [secondRelease.digest, '/signed/two', 'release-superseded']) {
    assert.throws(() => initialPolicy(setupSnapshot, { ...draft, release }), /RELEASE_SELECTION_REQUIRED/u)
  }
  assert.deepEqual(initialPolicy(setupSnapshot, draft), {
    candidateId: secondRelease.candidateId, rates: { [flash]: flashRate }, budgetCap: null,
  })
})

test('known rates prefill from the versioned table and accept valid edits', () => {
  assert.deepEqual(rateDefaults(offlinePricing, flash), flashRate)
  assert.equal(rateDefaults({ ...offlinePricing, schemaVersion: 2 }, flash), undefined)
  const rate = { ...flashRate, input: 200 }
  assert.deepEqual(initialPolicy(setupSnapshot, { ...draft, rate, budgetCap: 0 }).rates, { [flash]: rate })
  assert.deepEqual(rateDefaults(offlinePricing, flash), flashRate)
  for (const invalidRate of [{ ...rate, input: 0 }, { ...rate, input: 1.1 }, { ...rate, context: Number.MAX_SAFE_INTEGER }]) {
    assert.throws(() => initialPolicy(setupSnapshot, { ...draft, rate: invalidRate }), /INVALID_UNITS/u)
  }
})

test('unknown models require explicit confirmation of positive USD rates at the displayed precision', () => {
  const model = 'deepseek-future'
  assert.equal(rateDefaults(offlinePricing, model), undefined)
  assert.equal(rateDefaults(offlinePricing, 'constructor'), undefined)
  assert.throws(() => initialPolicy(setupSnapshot, { ...draft, model }), /CONFIRM_MODEL_TARIFF/u)
  const rate = { context: 300, input: parseUsd('0.123', 3), output: parseUsd('1.25', 3) }
  assert.deepEqual(rate, { context: 300, input: 123, output: 1250 })
  assert.throws(() => parseUsd('0.1234', 3), /INVALID_USD_AMOUNT/u)
  assert.throws(() => initialPolicy(setupSnapshot, { ...draft, model, rate }), /CONFIRM_MODEL_TARIFF/u)
  assert.throws(() => initialPolicy(setupSnapshot, { ...draft, model, rate: {}, confirmed: true }), /INVALID_UNITS/u)
  assert.throws(() => initialPolicy(setupSnapshot, { ...draft, model, rate: { ...rate, output: 0 }, confirmed: true }), /INVALID_UNITS/u)
  assert.deepEqual(initialPolicy(setupSnapshot, { ...draft, model, rate, confirmed: true }).rates, { [model]: rate })
})

test('launcher codes explain discovery, signed release and interpreter refusals in Chinese', () => {
  for (const [code, message] of Object.entries({
    CHECK_RELEASE_PATHS: /发行目录.*GIS_LAUNCHER_RELEASE_DIR/u,
    RELEASE_SELECTION_REQUIRED: /请选择.*已验签/u,
    RELEASE_DIGEST_MISMATCH: /摘要不一致.*重新选择/u,
    INCOMPLETE_RELEASE: /缺少必需文件/u,
    UNSAFE_RELEASE: /发行目录校验失败/u,
    SIGNATURE_INVALID: /签名无效/u,
    HASH_INVALID: /摘要不匹配/u,
    CHECK_LAUNCHER_PATHS: /核心程序路径/u,
    CHECK_LAUNCHER_NODE: /Node\.js.*未通过可信校验/u,
    CHECK_LAUNCHER_PYTHON: /Python.*未通过可信校验/u,
    CONFIRM_MODEL_TARIFF: /费率.*确认/u,
  })) {
    assert.match(launcherMessage(code), message)
    assert.match(launcherMessage(new Error(code)), message)
  }
  assert.match(launcherMessage(new Error('sensitive native details')), /操作结果未知/u)
})

test('launcher reports actionable recovery in both languages without echoing refusal codes', () => {
  const cases = [
    ['INCOMPLETE_RELEASE', /Reinstall the complete signed release.*refresh/u, /重新安装完整的签名发行版.*刷新/u],
    ['CHECK_LAUNCHER_NODE', /Restore the publisher-approved binary.*digest/u, /恢复发布方指定.*核对摘要/u],
    ['OCI_ENGINE_MISSING', /Install the selected Docker or Podman engine.*rerun/u, /安装所选的 Docker 或 Podman.*重新运行/u],
    ['CHECK_NATIVE_CREDENTIAL', /Unlock the system credential store.*set the credential again/u, /解锁系统凭据库.*重新设置凭据/u],
    ['POLICY_REVISION_MISMATCH', /Nothing was saved.*Reload the policy/u, /未保存.*重新载入策略/u],
    ['POLICY_WRITE_STATE_UNKNOWN', /unknown.*Reload.*confirm the saved values/u, /结果未知.*重新载入策略核对/u],
    ['ROLLBACK_FAILED', /previous deployment could not be restored.*switch record.*cleanup/u, /原部署恢复失败.*切换记录.*清理/u],
    ['INVALID_WORKBENCH', /local workbench connection.*startup log and loopback/u, /本地工作台连接.*启动日志和本机回环/u],
    ['WORKBENCH_FAILED', /instance was stopped.*system WebView.*instance log/u, /实例已停止.*系统 WebView.*实例日志/u],
    ['WORKBENCH_RELOAD_FAILED', /pack switch finished.*instance status.*system WebView.*stop and start/u, /整合包已切换.*WebView.*重新启动实例/u],
    ['DSH_TIMEOUT', /environment check.*startup log/u, /环境体检.*启动日志/u],
    ['IPC_UNAVAILABLE', /result is unknown.*logs and active processes/u, /操作结果未知.*日志和残留进程/u],
  ]
  for (const [code, en, zh] of cases) {
    const english = launcherMessage(new Error(code), 'en')
    const chinese = launcherMessage(code, 'zh')
    assert.match(english, en)
    assert.match(chinese, zh)
    assert.doesNotMatch(english, /\p{Script=Han}/u)
    assert.ok(!english.includes(code) && !chinese.includes(code))
  }
  for (const error of ['FUTURE_REASON', 'constructor', new Error('/private/runtime/credential.txt')]) {
    assert.match(launcherMessage(error, 'en'), /Refresh the launcher status and check the instance log/u)
    assert.match(launcherMessage(error, 'zh'), /刷新启动器状态并检查实例日志/u)
    assert.doesNotMatch(launcherMessage(error, 'en'), /FUTURE_REASON|constructor|private/u)
    assert.doesNotMatch(launcherMessage(error, 'zh'), /FUTURE_REASON|constructor|private/u)
  }
})

test('installation and credential states use the selected launcher language', () => {
  assert.equal(launcherLocale('en-GB'), 'en')
  assert.equal(launcherLocale('zh-TW'), 'zh')
  assert.equal(launcherLocale(''), 'zh')
  assert.match(installStatus('missing', 'en'), /No verified release.*--manifest-sha256.*refresh/u)
  assert.match(installStatus('missing', 'zh'), /未找到已验签.*--manifest-sha256.*刷新/u)
  assert.match(installStatus('failed', 'en'), /Resolve the reported issue.*refresh/u)
  const missing = { status: 'missing', backend: 'credential-manager' }
  assert.equal(credentialCard(missing, 'en').status, 'Setup required')
  assert.equal(credentialCard(missing, 'zh').status, '待设置')
  for (const locale of ['en', 'zh']) {
    const card = credentialCard(missing, locale)
    assert.ok(card.remediation.includes(card.button))
    assert.equal(card.configured, false)
  }
})

test('five-second status polls retain inventory and manual Refresh replaces choices with fresh list data', async t => {
  let inventory = { releaseCandidates: [firstRelease], packOptions: options }
  const calls = mockLauncher(t, request => request.action === 'list' ? { ...baseStatus, ...inventory }
    : { ...baseStatus, selected: 'city', running: ['city'], ...inventory })
  const initial = await refreshSnapshot()
  inventory = { releaseCandidates: [secondRelease], packOptions: [options[1]] }
  const next = await pollSnapshot(initial)
  assert.equal(statusPollMs, 5000)
  assert.equal(next.selected, 'city')
  assert.deepEqual(next.running, ['city'])
  assert.equal(next.packOptions, initial.packOptions)
  assert.equal(next.releaseCandidates, initial.releaseCandidates)
  assert.deepEqual((await pollSnapshot(next)).packOptions, options)
  const refreshed = await refreshSnapshot()
  assert.deepEqual(refreshed.releaseCandidates, [secondRelease])
  assert.deepEqual(refreshed.packOptions, [options[1]])
  assert.deepEqual(calls, [{ action: 'list' }, { action: 'status' }, { action: 'status' }, { action: 'list' }])
})

test('renderer inventory and select projection discard POSIX and Windows paths', async t => {
  const posix = '/private/releases/one'
  const windows = String.raw`C:\Users\name\secret\release`
  mockLauncher(t, () => ({ ...baseStatus, directory: posix, packOptions: [], releaseCandidates: [
    { ...firstRelease, directory: posix },
    { ...firstRelease, candidateId: posix },
    { ...secondRelease, version: windows },
    { ...secondRelease, directory: windows },
    { directory: windows, digest: firstRelease.digest, version: '1', source: 'resources' },
  ] }))
  const snapshot = await refreshSnapshot()
  assert.deepEqual(snapshot.releaseCandidates, [firstRelease, secondRelease])
  const labels = snapshot.releaseCandidates.map(candidate => releaseOption(candidate))
  assert.deepEqual(labels.map(({ value }) => value), [firstRelease.candidateId, secondRelease.candidateId])
  assert.match(labels[0].label, /SHA-256 aaaaaaaaaaaa/u)
  assert.doesNotMatch(JSON.stringify([snapshot, labels]), /private|directory|Users|secret/u)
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
    assert.match(details.dependencies.label, /lib\//u)
    assert.deepEqual(details.dependencies.packs.map(pack => pack.id), manifest.packs)
    assert.ok(details.dependencies.packs.every(pack => pack.label && pack.label !== pack.id))
    for (const domain of details.dependencies.domains) assert.ok(domains.some(entry => entry.id === domain && manifest.packs.includes(entry.packId)))
    assert.equal(details.authorization, undefined)
  }
  assert.match(developerNotice(), /GeoAI.*插件创建.*--include-dev.*单独授权.*dev-auth/u)
  const devDetails = packDetails(options.find(option => option.id === developer))
  assert.equal(devDetails.authorization, developerNotice())
  assert.equal(devDetails.dependencies, undefined)
})

test('policy changes require a launcher restart distinct from restarting an instance', () => {
  assert.equal(restartNotice({}), '')
  assert.equal(restartNotice({ fullLauncherRestartRequired: false }), '')
  assert.match(restartNotice({ fullLauncherRestartRequired: true }), /policy\.json.*整个启动器.*单独重启实例不足.*原预算/u)
})

const defaults = { probeTimeoutMs: 30_000, startupTimeoutMs: 60_000, concurrency: 4, minBytes: 1_073_741_824 }
const saved = { revision: 'a'.repeat(64), policy: { ...defaults, budgetCap: 300,
  rates: { [flash]: flashRate, 'deepseek-pro': { context: 10_000, input: 900, output: 1800 } } } }

test('the policy editor uses the four core defaults and validates exact integer bounds', () => {
  assert.deepEqual(Object.fromEntries(Object.entries(policyFields).map(([key, field]) => [key, field.default])), defaults)
  const minimum = { probeTimeoutMs: 1000, startupTimeoutMs: 1000, concurrency: 1, minBytes: 0 }
  const maximum = { probeTimeoutMs: 600_000, startupTimeoutMs: 600_000,
    concurrency: Number.MAX_SAFE_INTEGER, minBytes: Number.MAX_SAFE_INTEGER }
  for (const boundary of [defaults, minimum, maximum]) assert.deepEqual(policyUpdate(saved, boundary).policy, boundary)
  for (const field of Object.keys(defaults)) {
    for (const value of [minimum[field] - 1, maximum[field] + 1, 1234.5, NaN, Infinity, '', undefined, '2000']) {
      assert.throws(() => policyUpdate(saved, { ...defaults, [field]: value }),
        field.endsWith('TimeoutMs') ? /INVALID_TIMEOUT/u : /INVALID_POLICY_UNITS/u)
    }
  }
})

test('policy updates require the loaded revision, retain two model rates and report restart scope', async t => {
  let current = structuredClone(saved)
  const calls = mockLauncher(t, request => {
    if (request.action === 'get-policy') return structuredClone(current)
    if (request.expectedRevision !== current.revision) throw 'POLICY_REVISION_MISMATCH'
    current = { revision: 'c'.repeat(64), policy: { ...current.policy, ...request.policy }, effectScope: 'launcher-restart' }
    return current
  })
  const loaded = await send({ action: 'get-policy' })
  const draft = { ...defaults, concurrency: 6, rates: {}, budgetCap: 0, directory: '/ignored/private' }
  current = { ...current, revision: 'b'.repeat(64) }
  const request = policyUpdate(loaded, draft)
  assert.deepEqual(request, { action: 'update-policy', expectedRevision: saved.revision, policy: { ...defaults, concurrency: 6 } })
  await assert.rejects(send(request), error => {
    assert.match(launcherMessage(error), /其他进程修改.*未保存.*重新载入策略/u)
    return error === 'POLICY_REVISION_MISMATCH'
  })
  assert.equal(current.policy.concurrency, 4)
  const latest = await send({ action: 'get-policy' })
  const updated = await send(policyUpdate(latest, draft))
  assert.deepEqual(updated.policy.rates, saved.policy.rates)
  assert.equal(updated.policy.budgetCap, saved.policy.budgetCap)
  assert.equal(updated.policy.concurrency, 6)
  assert.equal(policyCard(updated).effectScope, 'launcher-restart')
  assert.deepEqual(policyCard(updated).models.map(row => row.split(' · ')[0]), [flash, 'deepseek-pro'])
  assert.deepEqual(calls.map(request => request.action), ['get-policy', 'update-policy', 'get-policy', 'update-policy'])
  assert.deepEqual(calls.filter(request => request.action === 'update-policy').map(request => request.expectedRevision),
    [saved.revision, latest.revision])
})

test('preview renders signed pack and tool differences, runtime tiers, exclusions and stale approvals', async t => {
  const exclusions = [[developer, flagship]]
  const diff = {
    allowed: true, mutualExclusions: exclusions, warnings: ['WORKFLOW_APPROVALS_STALE'],
    addedPacks: ['gis-pack-qgis'], removedPacks: ['gis-pack-vector-data'],
    addedTools: ['gis.qgis.inspect'], removedTools: ['vector.overlay.intersection'],
    addedDeferredTools: ['gis.qgis.inspect'], removedDeferredTools: ['vector.overlay.intersection'],
    runtimeRequirements: { schemaVersion: 2, mode: 'oci', engine: 'docker', capabilities: ['oci_sandbox', 'qgis_cartography'] },
  }
  const calls = mockLauncher(t, request => request.packs.includes(developer)
    ? { allowed: false, mutualExclusions: exclusions, warnings: ['PACKS_MUTUALLY_EXCLUSIVE'] } : diff)
  const request = { action: 'preview-pack-switch', id: 'city', authorizeGeoaiDev: false }
  const card = previewCard(await send({ ...request, packs: ['gis-pack-qgis'] }))
  assert.equal(card.allowed, true)
  assert.deepEqual(card.differences, [
    { kind: 'packs', label: '整合包', added: diff.addedPacks, removed: diff.removedPacks },
    { kind: 'tools', label: '工具', added: diff.addedTools, removed: diff.removedTools },
    { kind: 'deferred', label: '延迟挂载工具', added: diff.addedDeferredTools, removed: diff.removedDeferredTools },
  ])
  assert.deepEqual(card.runtime, ['OCI · docker', 'OCI 沙箱', 'QGIS 制图'])
  assert.deepEqual(card.exclusions, [developer + ' ↔ ' + flagship])
  assert.match(card.warnings[0], /旧部署.*审批将失效.*重新审批/u)
  const conflict = previewCard(await send({ ...request, packs: [developer, flagship] }))
  assert.equal(conflict.allowed, false)
  assert.deepEqual(conflict.exclusions, card.exclusions)
  assert.match(conflict.warnings[0], /互斥/u)
  assert.equal(conflict.runtime, undefined)
  assert.ok(conflict.differences.every(row => !row.added.length && !row.removed.length))
  assert.ok(calls.every(call => call.action === 'preview-pack-switch'))
})

test('preview and confirmed switch are separate calls, then the receipt is polled until a terminal report', async t => {
  const operationId = '00000000-0000-4000-8000-000000000001'
  const paths = [
    [['freezing', 'stopping', 'switching', 'starting', 'completed'], undefined, /切换完成/u],
    [['freezing', 'rejected-busy'], 'HOST_BUSY', /等待.*重新预览并确认/u],
    [['starting', 'rolled-back'], 'TARGET_START_FAILED', /原整合包恢复/u],
    [['stopping', 'manual-recovery-required'], 'CHECK_PREVIOUS_CLEANUP', /人工恢复/u],
  ]
  for (const [steps, reason, message] of paths) await t.test(steps.at(-1), async t => {
    const next = [...steps]
    const target = { id: 'city', packs: ['gis-pack-qgis'], authorizeGeoaiDev: false }
    const calls = mockLauncher(t, request => {
      if (request.action === 'preview-pack-switch') {
        assert.deepEqual(request, { action: 'preview-pack-switch', ...target })
        return { allowed: true, mutualExclusions: [], warnings: [], addedPacks: target.packs }
      }
      if (request.action === 'switch-packs') {
        assert.deepEqual(request, { action: 'switch-packs', ...target })
        return { operationId, state: 'pending' }
      }
      assert.deepEqual(request, { action: 'operation-status', operationId })
      const state = next.shift()
      assert.ok(state, 'no IPC after terminal result')
      return { operationId, state, reason: next.length && reason !== 'TARGET_START_FAILED' ? undefined : reason }
    })
    const preview = previewCard(await send({ action: 'preview-pack-switch', ...target }))
    assert.equal(preview.allowed, true)
    assert.deepEqual(preview.differences[0].added, target.packs)
    assert.deepEqual(calls.map(request => request.action), ['preview-pack-switch'])
    let operation = await send({ action: 'switch-packs', ...target })
    assert.equal(operation.state, 'pending')
    assert.equal(calls.length, 2)
    for (const step of steps) {
      assert.equal(operationCard(operation).active, true)
      operation = await pollOperation(operation)
      assert.equal(operation.state, step)
      if (step === 'starting' && reason === 'TARGET_START_FAILED') {
        assert.match(operationCard(operation).message, /正在恢复原整合包/u)
      }
    }
    const card = operationCard(operation)
    assert.equal(card.active, false)
    assert.match(card.message, message)
    if (operation.state === 'manual-recovery-required') {
      assert.match(card.reason, /无法确认旧实例已清理/u)
      assert.match(card.checklist.join(' '), /日志.*残留进程.*OCI.*配置.*单次授权/u)
    } else assert.deepEqual(card.checklist, [])
    assert.equal(await pollOperation(operation), operation)
    assert.equal(calls.length, steps.length + 2)
  })
})

test('a failed operation poll retains the receipt for a later status retry', async t => {
  const operation = { operationId: '00000000-0000-4000-8000-000000000002', state: 'starting' }
  let attempt = 0
  const calls = mockLauncher(t, () => {
    if (++attempt === 1) throw 'WORKBENCH_RELOAD_FAILED'
    return { ...operation, state: 'completed' }
  })
  await assert.rejects(pollOperation(operation), error => error === 'WORKBENCH_RELOAD_FAILED')
  assert.equal(operationCard(operation).active, true)
  assert.match(operationCard({ ...operation, reason: 'TARGET_START_FAILED' }).message, /正在恢复原整合包/u)
  assert.equal((await pollOperation(operation)).state, 'completed')
  assert.deepEqual(calls, Array(2).fill({ action: 'operation-status', operationId: operation.operationId }))
})

test('switch recovery distinguishes automatic rollback, restored packs and manual recovery in both languages', () => {
  const operation = { operationId: '00000000-0000-4000-8000-000000000003', reason: 'TARGET_START_FAILED' }
  const rollingBack = { ...operation, state: 'starting' }
  assert.match(operationCard(rollingBack, 'en').message, /Restoring the previous packs/u)
  assert.match(operationCard(rollingBack, 'zh').message, /正在恢复原整合包/u)
  const restored = { ...operation, state: 'rolled-back' }
  assert.match(operationCard(restored, 'en').message, /restored.*startup log.*environment check/u)
  assert.match(operationCard(restored, 'zh').message, /原整合包恢复.*启动日志.*环境体检/u)
  const recovery = { ...operation, state: 'manual-recovery-required', reason: 'ROLLBACK_FAILED' }
  const en = operationCard(recovery, 'en')
  const zh = operationCard(recovery, 'zh')
  assert.equal(en.active, false)
  assert.equal(zh.recovery, true)
  assert.match(en.reason, /previous deployment could not be restored/u)
  assert.match(zh.reason, /原部署恢复失败/u)
  assert.match(en.checklist.join(' '), /instance log.*remaining processes.*saved instance settings/u)
  assert.match(zh.checklist.join(' '), /实例日志.*残留进程.*实例配置/u)
})

test('native credential setup sends only the action and explains missing OS backends', async t => {
  const calls = mockLauncher(t, request => request.action === 'init-credential'
    ? { status: 'configured', backend: 'secret-service' }
    : { status: 'backend-unavailable', backend: 'secret-service' })
  assert.match(credentialCard(await send({ action: 'credential-status' })).remediation, /libsecret.*解锁 Secret Service/u)
  assert.equal(credentialCard(await send({ action: 'init-credential' })).configured, true)
  assert.deepEqual(calls, [{ action: 'credential-status' }, { action: 'init-credential' }])
  assert.match(credentialCard({ status: 'backend-unavailable', backend: 'credential-manager' }).remediation, /Windows.*可信 Python/u)
  assert.match(credentialCard({ status: 'backend-unavailable', backend: 'keychain' }).remediation, /解锁登录钥匙串/u)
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
  const policy = initialPolicy(setupSnapshot, { ...draft, budgetCap: 300 })
  assert.deepEqual(await send({ action: 'configure', policy }), { configured: true })
  assert.deepEqual(await send({ action: 'probe', model: flash, live: false }), { credential: true, rate: true, connected: null })
  assert.deepEqual(await send({ action: 'probe', model: flash, live: true }), { credential: true, rate: true, connected: true })
  assert.deepEqual(calls, [
    { action: 'configure', policy: { candidateId: secondRelease.candidateId,
      rates: { [flash]: flashRate }, budgetCap: 300 } },
    { action: 'probe', model: flash, live: false }, { action: 'probe', model: flash, live: true },
  ])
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
