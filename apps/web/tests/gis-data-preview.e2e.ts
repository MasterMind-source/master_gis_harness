/** Native Files → GIS Sidebar → authenticated Host renderer, without a model call. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { copyFile, readFile, mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import { expect, it } from 'vitest'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { launchWebScaffold, watchConsole, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, REPO_ROOT } from './support.ts'

it('opens bounded thumbnails and refusals through the native Session file Sidebar', async () => {
  const python = process.env.GIS_PREVIEW_PYTHON
  if (!python) throw new Error('GIS_PREVIEW_PYTHON must name the deployment Python with Pillow/GDAL')
  const temporary = await mkdtemp(join(tmpdir(), 'gis-preview-browser-'))
  const shots = process.env.GIS_TASK_OUTPUT ?? temporary
  const overlay = join(temporary, 'preview.yml')
  await writeFile(overlay, JSON.stringify([{ insert: [{ id: 'gis-data-preview', name: '@deepseek-ai/dsh-gis-data-preview', config: { python, workspaceRoot: tmpdir() } }] }]))
  let scaffold: WebScaffold | undefined
  let browser: Browser | undefined
  let page: Page | undefined
  try {
    scaffold = await launchWebScaffold({ extraOverlayPath: overlay, extraInstallAnchors: [join(REPO_ROOT, 'packages/gis/data-preview/package.json')] })
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    const consoleState = watchConsole(page)
    page.setDefaultTimeout(10000)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
    const agent = scaffold.ctx.agents.list()[0]
    if (!agent) throw new Error('connected workspace did not create an Agent')
    const cwd = agent.session.header.cwd ?? scaffold.workspaceCwd
    await promisify(execFile)(python, ['-I', '-c', `from PIL import Image
from osgeo import gdal,ogr,osr
import os,sys
p=sys.argv[1]
Image.new('RGB',(320,180),'#458da6').save(os.path.join(p,'preview.png'))
Image.new('RGB',(320,180),'#a66945').save(os.path.join(p,'preview.jpg'))
ds=gdal.GetDriverByName('GTiff').Create(os.path.join(p,'preview.tif'),64,32,1,gdal.GDT_Byte)
ds.GetRasterBand(1).Fill(130); ds=None
ds=ogr.GetDriverByName('GPKG').CreateDataSource(os.path.join(p,'preview.gpkg'))
s=osr.SpatialReference(); s.ImportFromEPSG(4326)
l=ds.CreateLayer('points',s,ogr.wkbPoint)
f=ogr.Feature(l.GetLayerDefn()); g=ogr.Geometry(ogr.wkbPoint); g.AddPoint_2D(1,2); f.SetGeometry(g); l.CreateFeature(f); ds=None
open(os.path.join(p,'refused.png'),'w').write('not png')`, cwd])
    const live = process.env.GIS_E2E_EVIDENCE
    if (live) {
      for (const [source, target] of [['sites.gpkg', 'preview.gpkg'], ['score.tif', 'preview.tif'], ['elevation.png', 'preview.png']] as const) {
        await copyFile(join(live, 'instances/table/workspace', source), join(cwd, target))
      }
    }
    agent.session.append('turn/start', { turn: 1 })
    agent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Inspect the workspace files.' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    agent.session.append('step/start', { turn: 1, step: 1 })
    agent.session.append('assistant/message', { stream: [], turn: 1, step: 1, message: createMessage({ role: 'assistant', content: [{ type: 'text', text: 'Preview files are ready.' }], source: { kind: 'model', provider: 'fixture', model: 'fixture' } }) }, { surfaceOp: 'append' })
    agent.session.append('step/end', { turn: 1, step: 1 })
    agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await scaffold.ctx.sessions.flush(agent.session)
    await page.getByText('Preview files are ready.', { exact: true }).waitFor()
    await page.locator('[data-sidebar-right-expand]').click()
    const column = page.locator('[data-rightbar-col]')
    await column.locator('[data-files-state="tree"]').waitFor({ state: 'visible' })
    for (const [name, format] of [['preview.png', 'PNG'], ['preview.jpg', 'JPEG'], ['preview.tif', 'GeoTIFF'], ['preview.gpkg', 'GPKG']] as const) {
      await column.locator('[data-files-entry="file"]').getByRole('button', { name, exact: true }).click()
      const pane = column.getByTestId('gis-preview')
      if (format === 'GeoTIFF') {
        await pane.getByTestId('gis-raster-stats').waitFor()
        expect(await pane.getByTestId('gis-spatial-summary').innerText()).toContain(live ? '3 × 3' : '64 × 32')
      } else if (format === 'GPKG') {
        await pane.getByTestId('gis-map-stage').waitFor()
        await pane.getByTestId('gis-attribute-table').waitFor()
      } else {
        await pane.getByTestId('gis-thumbnail').waitFor()
        await expect.poll(() => pane.getByTestId('gis-thumbnail').evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth > 0)).toBe(true)
      }
      expect(await pane.innerText()).toContain(format === 'GeoTIFF' ? 'GTiff' : format)
      expect(await pane.getByTestId('gis-science-badge').innerText()).toContain('Science UNKNOWN')
      await pane.locator('details > summary').first().click()
      const evidence = await pane.locator('details[open]').first().innerText()
      expect(evidence).toContain(String(agent.session.id))
      expect(evidence).toContain('Unverified')
      expect(evidence).toContain(createHash('sha256').update(await readFile(join(cwd, name))).digest('hex'))
      await mkdir(shots, { recursive: true })
      await page.screenshot({ path: join(shots, `sidebar-${format}.png`), fullPage: true })
      await pane.getByRole('button', { name: 'Close', exact: true }).click()
      await column.locator('[data-files-state=tree]').waitFor({ state: 'visible' })
    }
    await column.locator('[data-files-entry="file"]').getByRole('button', { name: 'refused.png', exact: true }).click()
    const pane = column.getByTestId('gis-preview')
    await expect.poll(() => pane.innerText()).toContain('FORMAT')
    expect(await pane.getByTestId('gis-thumbnail').count()).toBe(0)
    await page.screenshot({ path: join(shots, 'sidebar-refusal.png'), fullPage: true })
    expect(consoleState.pageErrors).toEqual([])
    await writeFile(join(shots, 'sidebar-evidence.json'), JSON.stringify({ formats: ['PNG','JPEG','GeoTIFF','GPKG'], refusal: 'FORMAT', session: String(agent.session.id), baseUrl: scaffold.baseUrl, pageErrors: consoleState.pageErrors, warnings: consoleState.warnings }, null, 2))
  } catch (error) {
    await page?.screenshot({ path: join(shots, 'sidebar-failure.png'), fullPage: true }).catch(() => {})
    if (page) await writeFile(join(shots, 'sidebar-failure.txt'), await page.locator('body').innerText())
    throw error
  } finally {
    try { await browser?.close() } finally {
      try { await scaffold?.close() } finally { await rm(temporary, { recursive: true, force: true }) }
    }
  }
}, 180000)
