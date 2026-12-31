/** Chromium IPC mock for the built renderer. It does not launch a Tauri WebView or an OS password dialog. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const { app: { security: { csp } } } = JSON.parse(await readFile(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'))
const origin = 'https://launcher.test'
const parcel = 'gis-pack-scenario-parcel-map'
const developer = 'gis-pack-geoai-dev'
const flash = 'deepseek-flash'
const flashRate = { context: 1_048_576, input: 140, output: 280 }
const release = { candidateId: 'release-1111111111111111-1', digest: 'a'.repeat(64), version: '1', source: 'resources' }
const defaults = { probeTimeoutMs: 30_000, startupTimeoutMs: 60_000, concurrency: 4, minBytes: 2 ** 30 }
const workspace = { id: 'maps', mode: 'native', engine: 'docker', packs: [parcel] }
const operationId = '00000000-0000-4000-8000-000000000001'
const assets = { '/index.html': 'text/html', '/style.css': 'text/css', '/main.js': 'text/javascript', '/model.js': 'text/javascript' }
const workspaceAndPolicyLabels = new Set([
  'Workspace ID (optional)', '工作区 ID（可选）', 'Shared budget limit (USD)', '共享预算上限（美元）',
  'DeepSeek model ID', 'DeepSeek 模型 ID', 'Context limit (tokens)', '上下文上限（Token）',
  'Input (USD per million tokens)', '输入（美元／百万 Token）', 'Output (USD per million tokens)', '输出（美元／百万 Token）',
  'Probe timeout (ms)', '探测超时（毫秒）', 'Startup timeout (ms)', '启动超时（毫秒）',
  'Concurrency', '并发数', 'Minimum free disk space (bytes)', '最低可用磁盘空间（字节）',
])

async function openMock(t, browser, packOptions, {
  configured = true, keyConfigured = configured, candidates = [release], saved, running = [],
  doctor = () => ({}), operationStatus, beforeConfigure, beforeProbe, beforeStart,
} = {}) {
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1200, height: 800 } })
  const errors = []
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  page.setDefaultTimeout(4000)
  page.on('pageerror', error => errors.push(error))
  page.on('console', entry => {
    if (entry.type() === 'error' && /Content Security Policy/iu.test(entry.text())) errors.push(entry.text())
  })
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    const contentType = Object.hasOwn(assets, url.pathname) && assets[url.pathname]
    if (url.origin !== origin || !contentType) {
      errors.push('Unexpected asset ' + url.pathname)
      return route.abort()
    }
    const body = await readFile(new URL('../dist' + url.pathname, import.meta.url))
    await route.fulfill({ body, contentType, headers: { 'Content-Security-Policy': csp } })
  })
  const snapshot = {
    selected: saved?.id ?? null, instances: saved ? [structuredClone(saved)] : [], running: [...running], cleanupFailed: [],
    usage: { requests: 3, pending: 0, committed: 8, overruns: 0, failed: false, budgetCap: null,
      promptTokens: 12345, completionTokens: 678, totalTokens: 13023,
      offlinePricing: { schemaVersion: 1, version: 1, currency: 'USD', rates: { [flash]: flashRate } } },
  }
  const policy = { revision: 'a'.repeat(64), policy: { ...defaults, rates: { [flash]: flashRate }, budgetCap: null } }
  const calls = []
  const requests = action => calls.filter(request => request.action === action)
  const savedRow = id => snapshot.instances.find(row => row.id === id)
  const keyStatus = () => ({ status: keyConfigured ? 'configured' : 'missing', backend: 'secret-service' })

  function dispatch(request) {
    const { action, id, ...config } = request
    switch (action) {
      case 'list': return { ...snapshot, packOptions: configured ? packOptions : [], releaseCandidates: configured ? [] : candidates }
      case 'status': return snapshot
      case 'credential-status': return keyStatus()
      case 'init-credential':
        keyConfigured = true
        return keyStatus()
      case 'configure': {
        assert.equal(configured, false)
        assert.equal(keyConfigured, true)
        beforeConfigure?.()
        configured = true
        const { rates, budgetCap } = request.policy
        Object.assign(policy.policy, { rates, budgetCap })
        snapshot.usage.budgetCap = budgetCap
        return { configured: true }
      }
      case 'probe':
        beforeProbe?.()
        return { credential: keyConfigured, rate: Object.hasOwn(policy.policy.rates, request.model), connected: null }
      case 'get-policy': return policy
      case 'update-policy':
        if (request.expectedRevision !== policy.revision) throw 'POLICY_REVISION_MISMATCH'
        Object.assign(policy.policy, request.policy)
        policy.revision = 'c'.repeat(64)
        policy.effectScope = 'launcher-restart'
        snapshot.usage.fullLauncherRestartRequired = true
        return policy
      case 'gis-doctor': return { schemaVersion: 2, os: 'linux', arch: 'x64', mode: request.mode, freeBytes: 2 ** 32,
        node: '24.18', engines: [{ engine: 'docker', installed: true, ready: true }], ready: true, degraded: false,
        capabilities: {}, checks: [], ...doctor(request) }
      case 'create':
        snapshot.instances.push({ id, ...config })
        return {}
      case 'select':
        snapshot.selected = id
        return {}
      case 'update':
        Object.assign(savedRow(id), config)
        return {}
      case 'delete':
        snapshot.instances = snapshot.instances.filter(row => row.id !== id)
        snapshot.selected = null
        return {}
      case 'verify': return { digest: 'd'.repeat(64) }
      case 'start':
        beforeStart?.()
        snapshot.running.push(id)
        return { id }
      case 'stop':
        snapshot.running = snapshot.running.filter(key => key !== id)
        return {}
      case 'preview-pack-switch': return { allowed: true, mutualExclusions: [], warnings: [], addedPacks: request.packs,
        removedPacks: savedRow(id).packs, runtimeRequirements: { schemaVersion: 2, mode: savedRow(id).mode,
          engine: savedRow(id).engine, capabilities: ['core_vector_table'] } }
      case 'switch-packs': return { operationId, state: 'pending' }
      case 'operation-status': return { operationId, ...operationStatus(snapshot) }
      default: assert.fail(`Unexpected launcher action ${action}`)
    }
  }

  await page.exposeFunction('mockLauncher', (name, args) => {
    try {
      assert.equal(name, 'launcher')
      assert.deepEqual(Object.keys(args), ['request'])
      calls.push(args.request)
      return { value: dispatch(args.request) }
    } catch (error) {
      if (typeof error === 'string') return { refusal: error }
      errors.push(error)
      throw error
    }
  })
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { value: 'Linux x86_64' })
    window.__TAURI__ = { core: { invoke: async (...args) => {
      const { value, refusal } = await window.mockLauncher(...args)
      if (refusal) throw refusal
      return value
    } } }
  })
  await page.goto(origin + '/index.html')
  await page.waitForSelector('#settings-toggle:enabled')
  await page.waitForSelector('#refresh:enabled')
  return { page, snapshot, policy, calls, requests }
}

async function assertSettings(page, expanded) {
  await page.waitForSelector(`#settings-toggle[aria-expanded="${expanded}"]`)
  assert.equal(await page.isVisible('#advanced-settings'), expanded)
}

async function assertFocus(page, id) {
  assert.equal(await page.evaluate(() => document.activeElement?.id), id)
}

async function assertNoKeyField(page) {
  assert.equal(await page.locator('input[type="password" i]').count(), 0)
  const textFields = await page.locator('input, textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"]')
    .evaluateAll(fields => fields.filter(field => !['checkbox', 'radio', 'button', 'submit', 'reset'].includes(field.type))
      .map(field => field.labels?.[0]?.textContent?.trim() ?? '<unlabelled field>'))
  assert.deepEqual(textFields.filter(label => !workspaceAndPolicyLabels.has(label)), [], 'Only workspace and policy fields may accept text')
}

async function assertNoOverflow(page, context) {
  const dimensions = await page.evaluate(() => {
    const root = document.documentElement
    const shell = document.querySelector('#app')
    const modal = document.querySelector('#advanced-settings')
    const panels = document.querySelector('#panels')
    return { viewport: root.clientWidth, content: Math.max(root.scrollWidth, document.body.scrollWidth, shell.scrollWidth),
      vertical: shell.scrollHeight - root.clientHeight,
      drawer: modal.open && (modal.scrollHeight > modal.clientHeight || panels.scrollWidth > panels.clientWidth) }
  })
  assert.ok(!dimensions.drawer && dimensions.vertical <= 0 && dimensions.content <= dimensions.viewport, `${context} ${JSON.stringify(dimensions)}`)
}

function contrast(first, second) {
  const luminance = color => color.match(/\d+/g).map(channel => {
    const srgb = Number(channel) / 255
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
  }).reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0)
  const values = [luminance(first), luminance(second)]
  return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05)
}

test('Chromium IPC mock', async t => {
  const { chromium } = await import(process.env.GIS_PLAYWRIGHT ? pathToFileURL(process.env.GIS_PLAYWRIGHT) : 'playwright-core')
  const browser = await chromium.launch({ executablePath: process.env.GIS_CHROMIUM })
  t.after(() => browser.close())
  const packOptions = JSON.parse(execFileSync(process.execPath, [
    fileURLToPath(new URL('../../../packages/gis/bundle-manifest/compile.mjs', import.meta.url)), '--pack-options',
  ], { encoding: 'utf8' }))

  await t.test('first run selects the verified release and one launch action saves and starts the workbench', async t => {
    const { page, calls, requests, snapshot } = await openMock(t, browser, packOptions, { configured: false })
    await assertSettings(page, false)
    assert.equal(await page.title(), 'master_gis')
    assert.equal(await page.isDisabled('#start'), true)
    assert.equal(await page.innerText('#credential-init'), '待配置密钥')
    assert.doesNotMatch(await page.innerText('body'), /预算|费率/u)
    assert.deepEqual(requests('configure'), [])
    await assertNoKeyField(page)
    await page.click('#blockers button')
    await page.waitForSelector('#start:enabled')
    assert.deepEqual(requests('init-credential'), [{ action: 'init-credential' }])
    assert.equal(await page.innerText('#credential-init'), 'API 已就绪')
    await assertNoKeyField(page)
    assert.deepEqual(requests('configure'), [{ action: 'configure', policy: { candidateId: release.candidateId,
      rates: { [flash]: flashRate }, budgetCap: 3_000_000_000 } }])
    assert.deepEqual(requests('probe'), [{ action: 'probe', model: flash, live: false }])
    await assertSettings(page, false)
    assert.equal(await page.getByRole('button', { name: '启动 master_gis', exact: true }).count(), 1)
    assert.deepEqual(await page.locator('button.primary:visible').allTextContents(), ['启动 master_gis'])
    assert.doesNotMatch((await page.locator('button').allTextContents()).join('\n'), /保存并验签|Save and verify/iu)
    const card = page.getByRole('button', { name: /^地块制图/u })
    await card.click()
    assert.equal(await card.getAttribute('aria-pressed'), 'true')
    assert.deepEqual(snapshot.instances, [])
    await page.getByRole('button', { name: '启动 master_gis', exact: true }).click()
    await page.waitForSelector('#stop:enabled')
    assert.deepEqual(calls.filter(call => ['create', 'select', 'update', 'verify', 'start'].includes(call.action)), [
      { action: 'create', id: 'map-parcel-map', mode: 'native', engine: 'docker', packs: [parcel] },
      { action: 'select', id: 'map-parcel-map' },
      { action: 'start', id: 'map-parcel-map', authorizeGeoaiDev: false },
    ])
    assert.equal(await page.innerText('#stop'), '停止 master_gis')
    assert.equal(await page.isVisible('#start'), false)
    assert.match(await page.innerText('#launch-note'), /运行中/u)
    await page.click('#stop')
    await page.waitForSelector('#start:enabled')
    await page.click('#new')
    await page.waitForSelector('#start:enabled')
    await assertSettings(page, true)
    assert.equal(await page.getAttribute('#id', 'placeholder'), 'map-parcel-map-2')
    await page.click('#save')
    await page.waitForSelector('#delete:enabled')
    assert.deepEqual(snapshot.instances.map(row => row.id), ['map-parcel-map', 'map-parcel-map-2'])
    await page.click('#delete')
    await page.click('dialog[open] #confirm')
    await page.waitForSelector('#id:enabled')
    assert.deepEqual(snapshot.instances.map(row => row.id), ['map-parcel-map'])
  })

  await t.test('multiple releases and unlisted USD rates need explicit first-run choices', async t => {
    const alternate = { ...release, candidateId: 'release-2222222222222222-2', version: '2' }
    const { page, requests } = await openMock(t, browser, packOptions, { configured: false, keyConfigured: true,
      candidates: [release, alternate] })
    assert.deepEqual(requests('configure'), [])
    await page.click('#blockers a')
    const next = page.locator('#setup-settings-fields button[type="submit"]')
    await next.click()
    await assertSettings(page, true)
    const releaseField = page.getByRole('combobox', { name: '已验签的发行版', exact: true })
    assert.equal(await releaseField.inputValue(), '')
    assert.equal(await releaseField.evaluate(field => field.validity.valueMissing), true)
    await releaseField.selectOption(alternate.candidateId)
    await page.getByLabel('共享预算上限（美元）', { exact: true }).fill('4.25')
    await page.click('#setup-rates > summary')
    const model = 'deepseek-unlisted'
    const input = page.getByLabel('输入（美元／百万 Token）', { exact: true })
    const output = page.getByLabel('输出（美元／百万 Token）', { exact: true })
    await page.getByLabel('DeepSeek 模型 ID', { exact: true }).fill(model)
    assert.equal(await input.inputValue(), '')
    assert.equal(await output.inputValue(), '')
    await page.getByLabel('上下文上限（Token）', { exact: true }).fill('10000')
    await input.fill('0.25')
    await output.fill('1.50')
    const confirm = page.getByRole('checkbox', { name: '我已核对并确认此模型的美元费率和上下文上限' })
    await confirm.check()
    await output.fill('1.75')
    assert.equal(await confirm.isChecked(), false)
    await next.click()
    assert.equal(await next.isVisible(), true)
    assert.deepEqual(requests('configure'), [])
    await confirm.check()
    await next.click()
    await page.waitForSelector('#start:enabled')
    assert.deepEqual(requests('configure'), [{ action: 'configure', policy: { candidateId: alternate.candidateId,
      rates: { [model]: { context: 10_000, input: 250, output: 1750 } }, budgetCap: 4_250_000_000 } }])
  })

  await t.test('automatic policy failure blocks launch and refreshing retries the create-only request', async t => {
    let fail = true
    const { page, requests } = await openMock(t, browser, packOptions, { configured: false, keyConfigured: true,
      beforeConfigure: () => { if (fail) throw 'POLICY_LOCK_UNAVAILABLE' } })
    assert.equal(await page.isDisabled('#start'), true)
    assert.match(await page.innerText('#blockers'), /策略设置失败.*策略正在被其他进程更新/u)
    assert.deepEqual(requests('probe'), [])
    fail = false
    await page.click('#blockers button')
    await page.waitForSelector('#start:enabled')
    await page.click('#refresh')
    await page.waitForSelector('#start:enabled')
    assert.equal(requests('configure').length, 2)
    assert.deepEqual(requests('probe'), [{ action: 'probe', model: flash, live: false }])
    assert.deepEqual(requests('update-policy'), [])
    assert.equal(await page.isVisible('#blockers'), false)
  })

  await t.test('offline probe retries do not recreate a policy after a successful first write', async t => {
    let fail = true
    const { page, requests } = await openMock(t, browser, packOptions, { configured: false, keyConfigured: true,
      beforeProbe: () => { if (fail) throw 'CREDENTIAL_UNAVAILABLE' } })
    assert.equal(await page.isDisabled('#start'), true)
    assert.match(await page.innerText('#blockers'), /找不到可用的系统凭据/u)
    fail = false
    await page.click('#blockers button')
    await page.waitForSelector('#start:enabled')
    assert.equal(requests('configure').length, 1)
    assert.deepEqual(requests('probe'), Array(2).fill({ action: 'probe', model: flash, live: false }))
  })

  await t.test('a user-edited first-run budget survives native key setup and requires manual save', async t => {
    const { page, requests } = await openMock(t, browser, packOptions, { configured: false })
    await page.click('#settings-toggle')
    await page.getByLabel('共享预算上限（美元）', { exact: true }).fill('1.25')
    await page.click('#credential-settings')
    await page.waitForSelector('#setup-settings-fields button:enabled')
    assert.deepEqual(requests('configure'), [])
    await page.click('#setup-settings-fields button')
    await page.waitForSelector('#start:enabled')
    assert.deepEqual(requests('configure'), [{ action: 'configure', policy: { candidateId: release.candidateId,
      rates: { [flash]: flashRate }, budgetCap: 1_250_000_000 } }])
  })

  await t.test('workspace creation keeps runtime and path choices separate from the existing profile', async t => {
    const { page, requests } = await openMock(t, browser, packOptions, { saved: workspace,
      doctor: () => ({ engines: [{ engine: 'podman', installed: true, ready: true }] }) })
    await page.click('#new')
    await page.fill('#id', 'rivers')
    assert.equal(await page.innerText('#workspace-path'), 'GIS_LAUNCHER_ROOT/instances/rivers/workspace')
    await page.selectOption('#mode', 'oci')
    await page.selectOption('#engine', 'podman')
    await page.click('#save')
    await page.waitForSelector('#delete:enabled')
    await page.keyboard.press('Escape')
    await page.click('#instances button[title="maps"]')
    await page.waitForSelector('#start:enabled')
    assert.deepEqual(requests('create'), [{ action: 'create', id: 'rivers', mode: 'oci', engine: 'podman', packs: [parcel] }])
    assert.deepEqual(requests('select').map(request => request.id), ['rivers', 'maps'])
    assert.equal(await page.inputValue('#mode'), 'native')
    assert.equal(await page.inputValue('#engine'), 'docker')
  })

  await t.test('dock, shortcuts, custom packs and tab navigation share one selection', async t => {
    const { page, requests } = await openMock(t, browser, packOptions, { saved: workspace })
    const water = 'gis-pack-scenario-watershed-map'
    await page.getByRole('button', { name: '流域制图' }).click()
    assert.equal(await page.inputValue('#pack-select'), water)
    assert.equal(await page.getAttribute('#hero', 'data-theme'), 'water')
    await page.selectOption('#pack-select', parcel)
    assert.equal(await page.innerText('#scenario-title'), '地块制图')
    assert.equal(await page.getAttribute('#hero', 'data-theme'), 'parcel')
    await page.click('#more-packs')
    await assertFocus(page, 'custom-packs-title')
    await page.check(`#packs input[value="${water}"]`)
    await page.waitForSelector('#start:enabled')
    assert.equal(await page.inputValue('#pack-select'), '')
    await page.focus('#packs-tab')
    await page.keyboard.press('ArrowRight')
    await assertFocus(page, 'diagnostics-tab')
    await page.keyboard.press('Escape')
    await assertSettings(page, false)
    await page.click('#custom')
    assert.equal(await page.isVisible('#packs-panel'), true)
    await page.click('#models-tab')
    await page.click('#credential-settings')
    await page.waitForSelector('#check-model:enabled')
    assert.deepEqual(requests('init-credential'), [{ action: 'init-credential' }])
    await page.mouse.click(4, 4)
    await assertSettings(page, false)
    assert.equal(await page.innerText('#scenario-title'), '自定义组合')
    assert.deepEqual(requests('configure'), [])
    assert.deepEqual(requests('probe'), [])
  })

  await t.test('both languages fit both viewports with the drawer collapsed and open', async t => {
    const { page, snapshot } = await openMock(t, browser, packOptions, { saved: { ...workspace, id: 'map-parcel-map' } })
    for (const [locale, lang, start, settings, card, numberLocale] of [
      ['zh', 'zh-CN', '启动 master_gis', '设置', '地块制图', 'zh-CN'],
      ['en', 'en', 'Launch master_gis', 'Settings', 'Parcel mapping', 'en-US'],
    ]) {
      if (locale === 'en') await page.click('#language')
      assert.equal(await page.getAttribute('html', 'lang'), lang)
      assert.equal(await page.innerText('#start'), start)
      assert.equal(await page.innerText('#settings-toggle'), settings)
      assert.equal(await page.locator('#scenario-cards button[aria-pressed="true"] strong').innerText(), card)
      for (const [width, height, colorScheme] of [[1200, 800, 'light'], [960, 680, 'dark']]) {
        const viewport = `${lang} ${width}×${height}`
        await page.setViewportSize({ width, height })
        await page.emulateMedia({ colorScheme })
        await assertSettings(page, false)
        await assertNoOverflow(page, `${viewport} collapsed`)
        if (process.env.GIS_SCREENSHOT && locale === 'zh' && width === 1200) {
          await page.screenshot({ path: process.env.GIS_SCREENSHOT, fullPage: true })
        }
        assert.equal(await page.isVisible('#blockers'), false)
        const dock = await page.locator('.dock').boundingBox()
        const hero = await page.locator('#hero').boundingBox()
        assert.equal(dock.y + dock.height, height)
        assert.equal(hero.height, dock.y)
        assert.equal(await page.locator('#hero').evaluate(node => node.scrollHeight === node.clientHeight), true)
        const directory = process.env.GIS_SCREENSHOT_DIR
        const capture = suffix => page.screenshot({ path: join(directory, `chromium-${locale}${suffix}-${width}x${height}.png`),
          animations: 'disabled' })
        if (directory) await capture('')
        await page.focus('#settings-toggle')
        await page.keyboard.press('Enter')
        await assertSettings(page, true)
        await assertFocus(page, 'settings-title')
        assert.equal(await page.getAttribute('#packs-tab', 'aria-selected'), 'true')
        if (directory && ((locale === 'zh') === (width === 1200))) await capture('-settings')
        for (const tab of ['diagnostics', 'workspaces', 'models']) {
          await page.click('#' + tab + '-tab')
          assert.equal(await page.isVisible('#' + tab + '-panel'), true)
          await assertNoOverflow(page, viewport + ' ' + tab)
        }
        await assertNoOverflow(page, `${viewport} open`)
        await assertNoKeyField(page)
        assert.equal(await page.locator('#packs input[type="checkbox"]').count(), packOptions.length)
        const { requests, promptTokens, completionTokens, totalTokens } = snapshot.usage
        assert.deepEqual(await page.locator('#usage strong').allTextContents(),
          [requests, promptTokens, completionTokens, totalTokens].map(value => value.toLocaleString(numberLocale)))
        await page.click('#settings-close')
        await assertSettings(page, false)
        await assertFocus(page, 'settings-toggle')
      }
    }
  })

  const screenshotDirectory = process.env.GIS_SCREENSHOT_DIR
  if (screenshotDirectory) await t.test('captures the launcher, pack dependencies and diagnostics in each system theme and viewport', async t => {
    const { page } = await openMock(t, browser, packOptions, { saved: workspace, doctor: () => ({
      capabilities: {
        core_vector_table: { status: 'ready', reason: { code: 'READY' } },
        qgis_cartography: { status: 'degraded', reason: { code: 'QGIS_VIEWER_UNAVAILABLE' } },
        geoai_gpu: { status: 'blocked', reason: { code: 'GPU_WORKER_UNAVAILABLE' } },
      },
      checks: [{ name: 'bwrap', ok: true, required: true }, { name: 'xpra', ok: false, required: false }],
    }) })
    await page.waitForSelector('#start:enabled')
    for (const locale of ['zh', 'en']) {
      if (locale === 'en') await page.click('#language')
      for (const [width, height] of [[1280, 800], [1200, 800], [960, 680], [620, 844]]) {
        await page.setViewportSize({ width, height })
        for (const theme of ['light', 'dark', 'forced-colors']) {
          await page.emulateMedia({
            colorScheme: theme === 'dark' ? 'dark' : 'light',
            forcedColors: theme === 'forced-colors' ? 'active' : 'none',
            reducedMotion: 'reduce',
          })
          const capture = async (suffix = '') => {
            await page.mouse.move(0, 0)
            const filename = `chromium-${locale}${suffix}-${width}x${height}-${theme}.png`
            await assertNoOverflow(page, filename)
            await page.screenshot({ path: join(screenshotDirectory, filename), animations: 'disabled' })
          }
          await capture()
          await page.click('#settings-toggle')
          await page.locator('#packs label:has(input:checked)').scrollIntoViewIfNeeded()
          await capture('-settings')
          await page.click('#diagnostics-tab')
          await capture('-diagnostics')
          await page.click('#settings-close')
          await assertSettings(page, false)
        }
      }
    }
  })

  await t.test('empty budget and release fields have contrasting borders in both system themes', async t => {
    const alternate = { ...release, candidateId: 'release-2222222222222222-2', version: '2' }
    const { page } = await openMock(t, browser, packOptions, { configured: false, keyConfigured: true,
      candidates: [release, alternate] })
    await page.click('#blockers a')
    await assertSettings(page, true)
    const budget = page.getByLabel('共享预算上限（美元）', { exact: true })
    const releaseField = page.getByRole('combobox', { name: '已验签的发行版', exact: true })
    await budget.fill('')
    assert.equal(await budget.inputValue(), '')

    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme })
      const panel = await page.locator('#panels').evaluate(node => getComputedStyle(node).backgroundColor)
      for (const [label, field] of [['budget', budget], ['release', releaseField]]) {
        await field.waitFor({ state: 'visible' })
        const { backgroundColor, borderTopColor, borderTopStyle, borderTopWidth } = await field.evaluate(node => {
          const { backgroundColor, borderTopColor, borderTopStyle, borderTopWidth } = getComputedStyle(node)
          return { backgroundColor, borderTopColor, borderTopStyle, borderTopWidth }
        })
        assert.equal(borderTopStyle, 'solid')
        assert.ok(parseFloat(borderTopWidth) > 0)
        const panelRatio = contrast(borderTopColor, panel)
        const fillRatio = contrast(borderTopColor, backgroundColor)
        const measurement = `${colorScheme} ${label} border vs panel ${panelRatio.toFixed(4)}:1, vs fill ${fillRatio.toFixed(4)}:1`
        t.diagnostic(measurement)
        assert.ok(panelRatio >= 4.38 && fillRatio >= 4.38, measurement)
      }
    }
  })

  await t.test('system themes keep status pills readable and forced colors show control borders and focus', async t => {
    const { page } = await openMock(t, browser, packOptions, { saved: workspace, doctor: () => ({
      checks: [{ name: 'bwrap', ok: true, required: true }, { name: 'xpra', ok: false, required: false }],
    }) })
    await page.waitForSelector('#start:enabled')
    await page.click('#settings-toggle')
    await page.click('#diagnostics-tab')
    await page.locator('#health details summary').click()
    const pills = [
      ['release', '.release .badge'],
      ['API ready', '#credential-init.ok'],
      ['capability tag', '#tags .chip:first-child'],
      ['limited functionality', '#health .health-summary .badge.warn'],
      ['passed', '#health details .badge.ok'],
      ['optional', '#health details .badge.warn'],
    ]
    const colors = selector => page.locator(selector).evaluate(node => {
      const { color, backgroundColor, borderColor, outlineColor, outlineStyle, outlineWidth } = getComputedStyle(node)
      return { color, backgroundColor, borderColor, outlineColor, outlineStyle, outlineWidth }
    })
    for (const [colorScheme, canvas] of [['light', 'rgb(244, 247, 250)'], ['dark', 'rgb(24, 31, 41)']]) {
      await page.emulateMedia({ colorScheme })
      assert.equal((await colors('html')).backgroundColor, canvas)
      const ratios = []
      for (const [label, selector] of pills) {
        const { color, backgroundColor } = await colors(selector)
        const ratio = contrast(color, backgroundColor)
        assert.ok(ratio >= 4.5, `${colorScheme} ${label} ${ratio.toFixed(2)}:1`)
        ratios.push(`${label} ${ratio.toFixed(2)}:1`)
      }
      t.diagnostic(`${colorScheme} ${ratios.join(', ')}`)
    }

    await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' })
    const warning = await colors('#health details .badge.warn')
    assert.ok(contrast(warning.color, warning.backgroundColor) >= 4.5)
    assert.ok(contrast(warning.borderColor, warning.backgroundColor) >= 3)
    await page.focus('#settings-close')
    await page.keyboard.press('Tab')
    await page.keyboard.press('Shift+Tab')
    await assertFocus(page, 'settings-close')
    const button = await colors('#settings-close')
    const dialog = await colors('#advanced-settings')
    assert.ok(contrast(button.borderColor, button.backgroundColor) >= 3)
    assert.ok(contrast(dialog.borderColor, dialog.backgroundColor) >= 3)
    assert.equal(button.outlineStyle, 'solid')
    assert.equal(button.outlineWidth, '2px')
    assert.ok(contrast(button.outlineColor, dialog.backgroundColor) >= 3)
    t.diagnostic(`forced colors warning text ${contrast(warning.color, warning.backgroundColor).toFixed(2)}:1, ` +
      `focus ring ${contrast(button.outlineColor, dialog.backgroundColor).toFixed(2)}:1`)
    await page.click('#settings-close')
    assert.equal(await page.locator('#terrain').isVisible(), false)
    assert.equal(await page.locator('#start').evaluate(node => getComputedStyle(node).transitionDuration), '0s')
  })

  await t.test('the running workspace previews and independently confirms a GeoAI target before a polled rollback', async t => {
    let finishRollback = false
    const { page, calls, requests, snapshot } = await openMock(t, browser, packOptions, { saved: workspace,
      running: [workspace.id], operationStatus: () => ({ state: finishRollback ? 'rolled-back' : 'starting', reason: 'TARGET_START_FAILED' }) })
    const target = { id: workspace.id, packs: [developer], authorizeGeoaiDev: true }
    await page.selectOption('#pack-select', developer)
    await assertSettings(page, true)
    await assertFocus(page, 'switch-title')
    await page.click('#preview-switch')
    await page.getByRole('dialog', { name: '授权本次预览？' }).waitFor()
    assert.deepEqual(requests('preview-pack-switch'), [])
    await page.click('dialog[open] #confirm')
    await page.locator('#preview-details').getByText(developer, { exact: true }).waitFor()
    assert.deepEqual(requests('preview-pack-switch'), [{ action: 'preview-pack-switch', ...target }])
    assert.deepEqual(requests('switch-packs'), [])
    assert.deepEqual(requests('operation-status'), [])
    await page.click('#confirm-switch')
    await page.getByRole('dialog', { name: '授权本次 GeoAI 部署？' }).waitFor()
    await page.keyboard.press('Escape')
    await page.waitForSelector('#confirm-switch:enabled')
    assert.deepEqual(requests('switch-packs'), [])
    await page.click('#confirm-switch')
    await page.click('dialog[open] #confirm')
    await page.locator('#switch-operation').getByText(/正在恢复原整合包/u).waitFor()
    assert.equal(await page.isDisabled('#stop'), true)
    finishRollback = true
    await page.locator('#switch-operation').getByText(/已使用原整合包恢复/u).waitFor()
    await page.waitForSelector('#stop:enabled')
    await page.click('#settings-close')
    assert.match(await page.innerText('#instances'), /运行中/u)
    assert.equal(await page.inputValue('#pack-select'), parcel)
    assert.deepEqual(requests('switch-packs'), [{ action: 'switch-packs', ...target }])
    assert.ok(requests('operation-status').length >= 2)
    for (const request of requests('operation-status')) assert.deepEqual(request, { action: 'operation-status', operationId })
    assert.deepEqual(calls.filter(call => ['update', 'start', 'stop'].includes(call.action)), [])
    assert.deepEqual(snapshot.instances, [workspace])
    assert.deepEqual(snapshot.running, [workspace.id])
  })

  await t.test('GeoAI recovery requests a fresh grant for the original saved config', async t => {
    const saved = { ...workspace, mode: 'oci', engine: 'docker', packs: [developer] }
    const { page, requests, snapshot } = await openMock(t, browser, packOptions, { saved, running: [saved.id],
      operationStatus: snapshot => {
        snapshot.running = []
        return { state: 'manual-recovery-required', reason: 'DEVELOPER_GRANT_REQUIRED' }
      },
    })
    await page.getByRole('button', { name: /^地块制图/u }).click()
    await page.click('#preview-switch')
    await page.click('#confirm-switch')
    await page.waitForSelector('#recover-geoai:enabled')
    assert.equal(await page.isDisabled('#start'), true)
    await page.focus('#recover-geoai')
    await page.keyboard.press('Escape')
    await assertSettings(page, false)
    await page.getByRole('link', { name: '打开 GeoAI 恢复', exact: true }).click()
    await assertFocus(page, 'switch-operation')
    assert.match(await page.innerText('#switch-operation'), /原 GeoAI 开发包需要新的单次授权/u)
    await page.click('#recover-geoai')
    await page.getByRole('dialog', { name: '授权恢复 GeoAI？' }).waitFor()
    assert.match(await page.innerText('#warning'), /使用原保存配置/u)
    await page.keyboard.press('Escape')
    await page.waitForSelector('#recover-geoai:enabled')
    assert.deepEqual(requests('start'), [])
    await page.click('#recover-geoai')
    await page.click('dialog[open] #confirm')
    await page.waitForSelector('#stop:enabled')
    assert.deepEqual(requests('start'), [{ action: 'start', id: saved.id, authorizeGeoaiDev: true }])
    assert.deepEqual(requests('update'), [])
    assert.deepEqual(snapshot.instances, [saved])
    assert.deepEqual(snapshot.running, [saved.id])
  })

  await t.test('required blockers stay visible while optional Xpra details stay in Diagnostics', async t => {
    let runtimeBlocked = true
    const { page, snapshot } = await openMock(t, browser, packOptions, { saved: workspace, doctor: () => ({
      ready: !runtimeBlocked,
      checks: [{ name: 'xpra', ok: false, required: false },
        { name: 'bwrap', ok: !runtimeBlocked, required: true }],
    }) })
    await assertSettings(page, false)
    assert.match(await page.innerText('#blockers'), /安装 bubblewrap.*用户命名空间/u)
    assert.equal(await page.isDisabled('#start'), true)
    assert.equal(await page.isVisible('#launch-note'), false)
    assert.doesNotMatch(await page.innerText('#blockers'), /Xpra|QGIS/u)
    await page.getByRole('link', { name: '查看环境体检', exact: true }).click()
    await assertSettings(page, true)
    await assertFocus(page, 'health-title')
    assert.match(await page.innerText('#health'), /可选.*Xpra/su)
    runtimeBlocked = false
    await page.click('#doctor')
    await page.waitForSelector('#start:enabled')
    await page.click('#settings-close')
    assert.equal(await page.isVisible('#blockers'), false)
    assert.equal(await page.isVisible('#launch-note'), false)

    snapshot.cleanupFailed = [workspace.id]
    snapshot.usage.budgetCap = snapshot.usage.committed = 3_000_000_000
    await page.click('#refresh')
    await page.waitForSelector('#refresh:enabled')
    await assertSettings(page, false)
    assert.match(await page.innerText('#blockers'), /共享预算 3\.00 美元已用完/u)
    assert.equal(await page.getByRole('link', { name: '刷新状态', exact: true }).isVisible(), true)
    assert.equal(await page.isDisabled('#start'), true)
    await page.getByRole('link', { name: '查看用量', exact: true }).click()
    await assertFocus(page, 'usage-title')
  })

  await t.test('Broker diagnostics block launch and display a copyable offline inspection command', async t => {
    let broker = { status: 'quarantine_blocked', availableRamMiB: 0, lockedRamMiB: 6144, totalRamMiB: 6144,
      active: 3, quarantined: 3, stale: 1, orphaned: 1 }
    const { page, requests } = await openMock(t, browser, packOptions, {
      saved: workspace, doctor: () => ({ broker }),
      beforeStart: () => { throw 'BROKER_EXHAUSTED' },
    })
    assert.match(await page.innerText('#blockers'), /隔离租约仍占用容量/u)
    assert.equal(await page.isDisabled('#start'), true)
    assert.deepEqual(await page.locator('button.primary:visible').allTextContents(), ['启动 master_gis'])
    await page.getByRole('link', { name: '查看环境体检', exact: true }).click()
    await assertFocus(page, 'health-title')
    const health = page.locator('#health')
    assert.match(await health.innerText(), /隔离租约阻止启动.*可用内存\s+0 MiB.*锁定内存\s+6,144 MiB.*隔离租约\s+3/su)
    assert.match(await health.innerText(), /docs\/gis\/operations\.zh\.md#recover-broker-leases/u)
    assert.equal(await health.locator('pre code').textContent(),
      'pnpm --filter @deepseek-ai/dsh-gis-sandbox-runner run broker inspect --db "<BROKER_DB>" --json')
    assert.equal(await health.locator('input, button').count(), 0)
    await assertNoKeyField(page)
    assert.deepEqual(requests('start'), [])

    broker = { ...broker, status: 'ready', availableRamMiB: 2048, lockedRamMiB: 4096, quarantined: 0 }
    await page.click('#doctor')
    await page.waitForSelector('#doctor:enabled')
    await page.click('#settings-close')
    await page.waitForSelector('#start:enabled')
    assert.equal(await page.isVisible('#blockers'), false)
    await page.click('#start')
    await page.waitForSelector('#error:visible')
    assert.match(await page.innerText('#error'), /启动 master_gis失败.*可用内存已耗尽/u)
    assert.equal(requests('start').length, 1)
  })

  for (const [locale, capabilityHint, failureText, viewCheck, retry] of [
    ['zh', /核对 Python、GDAL 和 PROJ/u, /环境体检失败。无法保存实例的环境体检结果/u, '查看环境体检', '重试环境体检'],
    ['en', /Check the Python, GDAL and PROJ runtimes/u, /The environment check failed\. Could not save the instance environment check/u,
      'View environment check', 'Retry environment check'],
  ]) {
    await t.test(`a failed environment check blocks launch and offers a primary-screen retry (${locale})`, async t => {
      let diagnose = () => ({ capabilities: { core_vector_table: {
        status: 'blocked', reason: { code: 'CORE_RUNTIME_UNAVAILABLE' },
      } } })
      const { page, requests } = await openMock(t, browser, packOptions, { saved: workspace, doctor: () => diagnose() })
      if (locale === 'en') await page.click('#language')
      await assertSettings(page, false)
      assert.match(await page.innerText('#blockers'), capabilityHint)
      assert.equal(await page.isDisabled('#start'), true)

      diagnose = () => { throw 'CHECK_INSTANCE_DOCTOR_SNAPSHOT' }
      await page.getByRole('link', { name: viewCheck, exact: true }).click()
      await page.click('#doctor')
      await page.waitForSelector('#doctor:enabled')
      await page.click('#settings-close')
      await assertSettings(page, false)
      assert.equal(await page.isVisible('#blockers'), true)
      assert.match(await page.innerText('#blockers'), failureText)
      assert.equal(await page.isDisabled('#start'), true)

      diagnose = () => ({})
      const blocker = page.locator('#blockers')
      await blocker.getByRole('button', { name: retry, exact: true }).click()
      await page.waitForSelector('#start:enabled')
      await assertSettings(page, false)
      assert.equal(await blocker.isVisible(), false)
      const request = { action: 'gis-doctor', mode: workspace.mode, engine: workspace.engine, packs: workspace.packs }
      assert.deepEqual(requests('gis-doctor'), [request, request, request])
      assert.deepEqual(requests('start'), [])
    })
  }

  await t.test('policy edits compare the loaded revision and require a reload after conflicts', async t => {
    const { page, requests, policy } = await openMock(t, browser, packOptions)
    await page.click('#settings-toggle')
    await page.click('#models-tab')
    await page.click('#policy-title')
    const concurrency = page.getByLabel('并发数', { exact: true })
    const firstRevision = policy.revision
    policy.revision = 'b'.repeat(64)
    policy.policy.concurrency = 5
    await concurrency.fill('6')
    await page.click('#policy-save')
    await page.locator('#policy-feedback').getByText(/策略已被其他进程修改.*重新载入策略/u).waitFor()
    await page.keyboard.press('Escape')
    await assertSettings(page, false)
    assert.equal(await page.isDisabled('#start'), true)
    await page.click('#blockers a')
    await assertFocus(page, 'policy-title')
    assert.equal(await page.isDisabled('#policy-save'), true)
    assert.equal(policy.policy.concurrency, 5)
    assert.equal(await concurrency.inputValue(), '6')
    await page.click('#policy-reload')
    await page.waitForSelector('#policy-save:enabled')
    assert.equal(await concurrency.inputValue(), '5')
    await concurrency.fill('7')
    await page.click('#policy-save')
    await page.waitForSelector('#policy-badge:visible')
    assert.deepEqual(requests('update-policy'), [
      { action: 'update-policy', expectedRevision: firstRevision, policy: { ...defaults, concurrency: 6 } },
      { action: 'update-policy', expectedRevision: 'b'.repeat(64), policy: { ...defaults, concurrency: 7 } },
    ])
    assert.deepEqual(policy.policy.rates, { [flash]: flashRate })
    assert.equal(policy.policy.budgetCap, null)
    await page.click('#settings-close')
    assert.match(await page.innerText('#blockers'), /退出并重新打开 master_gis/u)
    assert.equal(await page.isDisabled('#start'), true)
    await page.getByRole('link', { name: '查看启动器策略', exact: true }).click()
    await assertFocus(page, 'policy-title')
  })
})
