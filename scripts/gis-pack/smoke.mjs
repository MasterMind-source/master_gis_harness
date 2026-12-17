/** Exercise one installed DSPack Profile against the real CLI carrier and native tool executor. */
import assert from 'node:assert/strict'
import { watch } from 'node:fs'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const [host, profile, workspace, reportPath, browserModule] = process.argv.slice(2)
const require = createRequire(join(host, 'package.json'))
const { runProfile } = await import(pathToFileURL(join(host, 'lib/profile-boot.js')))
const { loadLayeredEnv } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')))
const { SessionId } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-session')))
const { LlmAdapter, createUserMessage } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')))
const expected = JSON.parse(await readFile(join(process.env.DSH_HOME, 'profiles', profile, 'pack-admission.json')))
const report = { profile, browser: 'UNVERIFIED' }

class Recorder extends LlmAdapter {
  requests = []
  async resolveModel(provider, id) {
    return { provider, id, name: id, context: { contextWindow: 1000000 } }
  }
  async *stream(options) {
    this.requests.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Ready.' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const patchFiles = browserModule
  ? [fileURLToPath(new URL('../../apps/web/tests/pin-browse-picker.overlay.yml', import.meta.url))] : []
const { ctx } = await runProfile({
  environment: loadLayeredEnv('dsh'), profile, patchFiles,
  args: ['--port', '0', '--host', '127.0.0.1', '--no-open'],
})
let handle
let browser
try {
  const adapter = new Recorder()
  ctx.llm.registerAdapter(['offline-verification'], adapter)
  handle = await ctx.agents.create({
    sessionId: SessionId(crypto.randomUUID()), meta: { cwd: workspace },
    agentOptions: { provider: 'offline-verification', model: 'offline-verification' },
    setup: agentCtx => ctx.agentPresets.mount(agentCtx).then(() => undefined),
  })
  const agent = handle.agent
  const snapshot = await ctx.skills.snapshot({ cwd: workspace, scope: agent })
  assert.deepEqual(snapshot.skills.map(skill => skill.name).sort(), [...expected.skills].sort())
  const run = async text => {
    const before = adapter.requests.length
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await agent.whenIdle()
    assert.ok(adapter.requests.length > before)
    return adapter.requests.slice(before).find(request => request.purpose !== 'session-title')
  }
  const native = async (name, args, signal = new AbortController().signal) => {
    const calls = [{ type: 'tool-call', id: crypto.randomUUID(), name, arguments: JSON.stringify(args) }]
    return ctx.tools.execute({ agent, calls, signal })
  }
  const diagnostic = 'skill-gis-environment-diagnosis'
  const request = await run('List the workbench capabilities.')
  const catalog = request.messages.find(message => message.source?.kind === 'skill-catalog' && !message.source.superseded)
  assert.ok(catalog)
  const names = [...new Set(JSON.stringify(catalog.content).match(/skill-[a-z0-9]+(?:-[a-z0-9]+)*/gu))].sort()
  assert.deepEqual(names, [...expected.modelSkills].sort())
  const denied = await native('skill', { name: diagnostic })
  assert.match(denied.results[0].result.error.message, /not available for model invocation/u)
  const gesture = await run('/' + diagnostic)
  assert.ok(gesture.messages.some(message => message.source?.kind === 'skill-invocation' && message.source.name === diagnostic))
  report.skillAdmission = { model: names, user: diagnostic }
  // Exercise an installed, profile-admitted tool through the DSH executor.
  const result = await native('skill', { name: names[0] })
  assert.equal(result.results[0].result.error, undefined)
  report.representativeTool = { name: 'skill', result: 'PASS' }

  const ownOverride = join(workspace, 'skills', names[0])
  const installedSkill = join(process.env.DSH_HOME, 'profiles', profile, 'skills', names[0], 'SKILL.md')
  const original = await readFile(installedSkill, 'utf8')
  const waitForSource = async source => {
    for (let attempt = 0; attempt < 80; attempt++) {
      const current = await ctx.skills.snapshot({ cwd: workspace, scope: agent })
      if (current.skills.find(skill => skill.name === names[0])?.source === source) return
      await delay(125)
    }
    throw new Error(`Skill source did not become ${source}`)
  }
  await mkdir(ownOverride, { recursive: true })
  await writeFile(join(ownOverride, 'SKILL.md'), original.replace(/^description:.*$/mu, 'description: Local GIS override.'))
  try {
    await waitForSource('project-dsh')
  } finally {
    await rm(ownOverride, { recursive: true })
  }
  await waitForSource('bundled')
  report.manualSkillCoexistence = 'PASS'

  if (profile === 'gis-core') {
    const python = process.env.GIS_BACKEND_PYTHON ?? '/usr/bin/python3'
    execFileSync(python, ['-I', '-B', '-c', `
from osgeo import ogr, osr
from pathlib import Path
path = Path('m4-probe.gpkg')
if path.exists():
    raise RuntimeError('Fixture already exists')
dataset = ogr.GetDriverByName('GPKG').CreateDataSource(str(path))
crs = osr.SpatialReference()
crs.ImportFromEPSG(4326)
layer = dataset.CreateLayer('features', crs, ogr.wkbPoint)
feature = ogr.Feature(layer.GetLayerDefn())
feature.SetGeometry(ogr.CreateGeometryFromWkt('POINT (141 35)'))
if layer.CreateFeature(feature) != 0:
    raise RuntimeError('Could not seed fixture')
dataset = None
`], { cwd: workspace, timeout: 15000 })
    const args = { input: 'm4-probe.gpkg', layer: 'features', targetCrs: 'EPSG:32654', output: 'm4-result.gpkg' }
    const step = ctx.tools.executable('vector.reproject', agent)
    assert.ok(step, 'expected native projection tool')
    const response = await native('vector.reproject', args)
    const outcome = response.results[0].result
    assert.equal(outcome.isError, false, JSON.stringify(outcome))
    assert.ok(outcome.value.qc.passed)
    assert.match(outcome.value.engine.operation.databaseIdentity, /^sha256:[a-f0-9]{64}$/u)
    const before = (await readdir(workspace)).sort()
    const controller = new AbortController()
    const observe = watch(workspace, { persistent: false }, (_event, filename) => {
      if (filename?.startsWith('.gis-coordinate-')) controller.abort()
    })
    try {
      const cancelled = await native('vector.reproject', { ...args, output: 'm4-cancelled.gpkg' },
        AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]))
      assert.ok(controller.signal.aborted, 'cancellation must observe the private work directory')
      assert.notEqual(cancelled.results[0]?.result.isError, false)
      assert.deepEqual((await readdir(workspace)).sort(), before)
    } finally {
      observe.close()
    }
    report.representativeTool = { name: 'vector.reproject', result: 'PASS', proj: outcome.value.engine.operation.databaseIdentity }
    report.cancellationCleanup = 'IN_FLIGHT_PRIVATE_WORKSPACE_REMOVED'
    await rm(join(workspace, args.input))
    await rm(join(workspace, args.output))
  }
  const active = [...ctx.loader.entries()].filter(entry => entry.options.name === '@deepseek-ai/dsh-gis-data-preview')
  assert.ok(active.length)
  report.dataPreviewRows = active.map(entry => entry.options.id)

  if (browserModule) {
    ctx.effect(() => ctx.llm.registerAdapter(['deepseek'], new class extends Recorder {
      providerInfo(provider) { return { id: provider, name: 'Offline Browser Fixture' } }
      async listModels(provider) { return [{ provider, id: 'offline-verification', name: 'Offline Browser Fixture' }] }
    }()))
    const { chromium } = await import(pathToFileURL(browserModule))
    const previewAsset = 'm4-browser-raster.tif'
    execFileSync(process.env.GIS_BACKEND_PYTHON ?? '/usr/bin/python3', ['-I', '-B', '-c', `
from osgeo import gdal, osr
gdal.UseExceptions()
data = gdal.GetDriverByName('GTiff').Create('${previewAsset}', 16, 16, 1, gdal.GDT_Byte)
crs = osr.SpatialReference()
crs.ImportFromEPSG(4326)
data.SetProjection(crs.ExportToWkt())
data.SetGeoTransform([140, .01, 0, 35, 0, -.01])
data.GetRasterBand(1).Fill(42)
data = None
`], { cwd: workspace, timeout: 15000 })
    try {
      await ctx.settings.mutate('ui-settings-general', [{ op: 'set', path: ['welcomeNoticeVersion'], value: '2026-09-28.1' }])
      for (const record of ctx.workspaceRegistry.list()) await ctx.workspaceRegistry.delete(record.id)
      await ctx.workspaceRegistry.initializeDefault(async () => workspace)
      browser = await chromium.launch({ headless: true,
        args: ['--disable-background-networking', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] })
      const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1520, height: 980 } })
      const origin = `http://127.0.0.1:${ctx.webServer.port}`
      await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort())
      await page.goto(ctx.connection.authenticatedUrl(origin))
      await page.waitForSelector('[class*="frame"]', { timeout: 30000 })
      async function dismiss() {
        for (let attempt = 0; attempt < 4; attempt++) {
          await delay(250)
          const dialog = page.getByRole('dialog').first()
          if (!await dialog.isVisible()) break
          const button = dialog.getByRole('button', { name: /Continue|Skip|Later|Close/iu }).first()
          if (await button.isVisible()) await button.click()
          else await page.keyboard.press('Escape')
        }
      }
      await dismiss()
      for (let attempt = 0; attempt < 24 && ctx.agents.list().length < 2; attempt++) {
        const entry = page.locator('[role="treeitem"]').first()
        const create = page.getByRole('button', { name: /New session|New chat/u }).first()
        if (attempt === 3 && await entry.isVisible()) await entry.click()
        if (attempt === 8 && await create.isVisible()) await create.click()
        await delay(250)
      }
      if (ctx.agents.list().length < 2) {
        const nav = page.getByRole('button', { name: /sidebar|navigation/iu }).first()
        const add = page.getByRole('button', { name: 'Add workspace', exact: true })
        if (!await add.isVisible() && await nav.isVisible()) await nav.click()
        if (await add.isVisible()) {
          await add.click()
          const picker = page.getByRole('dialog', { name: 'Select Workspace Directory' })
          await picker.getByRole('button', { name: 'Edit path' }).click()
          const path = picker.getByRole('textbox', { name: 'Edit path' })
          await path.fill(workspace)
          await path.press('Enter')
          await picker.getByRole('button', { name: 'Open', exact: true }).click()
        }
      }
      await dismiss()
      report.browserText = (await page.locator('body').innerText()).slice(0, 1500)
      const column = page.locator('[data-rightbar-col]')
      const tree = column.locator('[data-files-state="tree"]')
      if (!await tree.isVisible()) {
        const entry = page.locator('[role="treeitem"]').first()
        if (await entry.isVisible()) await entry.click()
        const expand = page.locator('[data-sidebar-right-expand]')
        if (await expand.isVisible()) await expand.click()
        const guide = column.locator('[data-sidebar-right-guide-entry="files"]')
        if (await guide.isVisible()) await guide.click()
        else {
          const tab = column.locator('[data-dockkit-tab]').filter({ hasText: 'Files' }).first()
          if (await tab.isVisible()) await tab.click()
        }
      }
      await tree.waitFor({ state: 'visible', timeout: 20000 })
      await column.locator('[data-files-entry="file"]').getByRole('button', { name: previewAsset, exact: true })
        .click({ timeout: 15000 })
      const preview = column.getByTestId('gis-preview')
      await preview.getByTestId('gis-band-preview').waitFor({ timeout: 20000 })
      delete report.browserText
      report.browser = 'PASS'
      report.clientPreview = { file: previewAsset, renderer: 'gis-band-preview' }
    } finally {
      await rm(join(workspace, previewAsset), { force: true })
    }
  }
  report.status = 'PASS'
} finally {
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n')
  await browser?.close()
  await handle?.dispose()
  await ctx.fiber.dispose()
}
