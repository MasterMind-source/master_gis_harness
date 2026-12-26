/** Exercise the embedded renderer with an in-memory host and no HTTP server. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'

test('instance editing, one-shot grants, launch, stop, delete and responsive status', async t => {
  const { chromium } = await import(process.env.GIS_PLAYWRIGHT ? pathToFileURL(process.env.GIS_PLAYWRIGHT) : 'playwright-core')
  const browser = await chromium.launch({ executablePath: process.env.GIS_CHROMIUM })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1120, height: 810 } })
  const errors = []
  page.setDefaultTimeout(4000)
  page.on('pageerror', error => errors.push(error))
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    const file = url.pathname.slice(1)
    if (url.origin !== 'https://launcher.test' || !['index.html', 'style.css', 'main.js', 'model.js'].includes(file)) return route.abort()
    const contentType = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html'
    await route.fulfill({ body: await readFile(new URL('../dist/' + file, import.meta.url)), contentType })
  })
  const calls = []
  const packOptions = JSON.parse(execFileSync(process.execPath, [
    fileURLToPath(new URL('../../../packages/gis/bundle-manifest/compile.mjs', import.meta.url)), '--pack-options',
  ], { encoding: 'utf8' }))
  const snapshot = {
    selected: null, instances: [], running: [], cleanupFailed: [],
    usage: process.env.GIS_USAGE_ROOT ? JSON.parse(execFileSync(process.execPath, [
      fileURLToPath(new URL('../../../packages/gis/launcher-core/lib/cli.js', import.meta.url)), process.env.GIS_USAGE_ROOT, 'usage',
    ], { encoding: 'utf8' })) : { requests: 3, pending: 0, committed: 8, overruns: 0, failed: false, budgetCap: null,
      promptTokens: 12345, completionTokens: 678, totalTokens: 13023 },
  }
  await page.exposeFunction('host', (name, { request }) => {
    assert.equal(name, 'launcher')
    calls.push(request)
    const { action, id, ...config } = request
    switch (action) {
      case 'list': return { ...snapshot, packOptions, releaseCandidates: [] }
      case 'status': return snapshot
      case 'credential-status': return { status: 'configured', backend: 'credential-manager', remediation: null }
      case 'get-policy': return {
        revision: 'a'.repeat(64),
        policy: { probeTimeoutMs: 30_000, startupTimeoutMs: 60_000, concurrency: 4, minBytes: 2 ** 30,
          rates: {}, budgetCap: snapshot.usage.budgetCap },
      }
      case 'gis-doctor': return { schemaVersion: 2, mode: request.mode, os: 'win32', arch: 'x64', freeBytes: 2 ** 32,
        node: '24.18', engines: [], ready: false, degraded: false, capabilities: {},
        checks: [{ name: 'wsl2', ok: false, action: 'Set up WSL2' }] }
      case 'create': snapshot.instances.push({ id, ...config }); break
      case 'select': snapshot.selected = id; break
      case 'update': Object.assign(snapshot.instances.find(i => i.id === id), config); break
      case 'delete': snapshot.instances = snapshot.instances.filter(i => i.id !== id); snapshot.selected = null; break
      case 'verify': return { digest: 'd'.repeat(64) }
      case 'start': snapshot.running.push(id); return { id }
      case 'stop': snapshot.running = snapshot.running.filter(key => key !== id); break
      default: assert.fail(action)
    }
  })
  await page.addInitScript(() => { window.__TAURI__ = { core: { invoke: (...args) => window.host(...args) } } })
  await page.goto('https://launcher.test/index.html')
  await page.fill('#id', 'city')
  await page.selectOption('#mode', 'oci')
  await page.check('[value=gis-pack-cartography-pro]')
  await page.check('[value=gis-pack-qgis]')
  await page.click('#save')
  await page.waitForSelector('#start:enabled')
  assert.deepEqual(snapshot.instances[0].packs.toSorted(), [
    'gis-pack-cartography-pro', 'gis-pack-qgis', 'gis-pack-vector-data',
  ])
  assert.match(await page.innerText('#health'), /WSL2.*|Docker Desktop/)
  assert.doesNotMatch(await page.innerText('#usage'), /未上报/)
  assert.equal(await page.locator('#packs input').count(), packOptions.length)
  const all = '[value=gis-pack-workbench-all]'
  const dev = '[value=gis-pack-geoai-dev]'
  await page.check(all)
  await page.check(dev)
  assert.ok(await page.isDisabled('#verify'))
  assert.ok(await page.isDisabled('#start'))
  await page.uncheck(all)
  await page.click('#verify')
  await page.click('#confirm')
  await page.waitForSelector('#start:enabled')
  assert.match(await page.innerText('#verification'), /SHA-256/)
  for (const [width, colorScheme] of [[1120, 'light'], [390, 'dark']]) {
    await page.setViewportSize({ width, height: 810 })
    await page.emulateMedia({ colorScheme })
    const { requests, promptTokens, completionTokens, totalTokens } = snapshot.usage
    assert.ok(totalTokens > 0 && promptTokens + completionTokens === totalTokens)
    assert.deepEqual(await page.locator('#usage strong').allTextContents(),
      [requests, promptTokens, completionTokens, totalTokens].map(n => n.toLocaleString('zh-CN')))
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    if (process.env.GIS_SCREENSHOT && width === 1120) await page.screenshot({ path: process.env.GIS_SCREENSHOT, fullPage: true })
  }
  await page.click('#start')
  await page.keyboard.press('Escape')
  await page.waitForSelector('#start:enabled')
  assert.equal(calls.filter(item => item.action === 'start').length, 0)
  await page.click('#start')
  await page.click('#confirm')
  await page.waitForSelector('#stop:enabled')
  assert.ok(await page.isVisible('#preview-switch'))
  assert.equal(calls.find(item => item.action === 'start').authorizeGeoaiDev, true)
  assert.ok(!('authorizeGeoaiDev' in snapshot.instances[0]))
  await page.click('#new')
  await page.fill('#id', 'park')
  await page.click('#save')
  await page.click('nav button:has-text("city")')
  await page.click('#stop')
  await page.click('#delete')
  await page.click('#confirm')
  await page.waitForSelector('#id:enabled')
  assert.deepEqual(snapshot.instances.map(i => i.id), ['park'])
  assert.deepEqual(snapshot.running, [])
  assert.deepEqual(errors, [])
})
