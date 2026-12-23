/** Offline component QA. Pass a directory with metrics.jsonl, sample.png and sample.json. */
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'
import { build } from 'vite'

const directory = resolve(process.argv[2])
const entry = resolve(import.meta.dirname, '../src/training-panel.tsx')
const result = await build({
  configFile: false, root: resolve(import.meta.dirname, '..'), logLevel: 'error',
  esbuild: { jsx: 'automatic' }, define: { 'process.env.NODE_ENV': '"production"' },
  build: { write: false, lib: { entry, name: 'Panel', formats: ['iife'] } },
})
const outputs = [result].flat().flatMap(bundle => bundle.output)
const js = outputs.find(o => o.type === 'chunk').code
const css = outputs.find(o => o.fileName.endsWith('.css')).source
const data = await Promise.all(['metrics.jsonl', 'sample.png', 'sample.json'].map(async name =>
  [name, (await readFile(join(directory, name))).toString('base64')]))
const browser = await chromium.launch()
const log = { chromium: browser.version(), console: [], pageerror: [], requests: [], checks: [] }
try {
  for (const [width, lang, theme] of [[440, 'zh', 'light'], [390, 'en', 'dark']]) {
    const page = await browser.newPage({ offline: true, viewport: { width, height: 900 } })
    page.on('console', message => log.console.push(message.type()))
    page.on('pageerror', error => log.pageerror.push(error.name))
    page.on('request', request => log.requests.push(new URL(request.url()).protocol))
    await page.route('**/*', route => route.abort())
    await page.setContent(`<html lang="${lang}"><style>body{margin:0}
      ${theme === 'dark' ? ':root{--dsw-alias-bg-layer-1:#15191e;--dsw-alias-bg-layer-2:#21272f;--dsw-alias-label-primary:#eee}' : ''}
      ${(await readFile('packages/gis/data-preview/src/client/GisPreview.module.css', 'utf8')).split('.card {')[0]}
      ${css}</style><main data-rightbar-col><aside data-sidebar-right-panel="push" data-sidebar-right-open>
      <section class="root" data-testid="gis-preview"><header class="topBar">${lang === 'zh' ? 'GIS 工作台 · 模拟训练' : 'GIS workbench · Simulated training'}</header>
      </section></aside></main></html>`)
    await page.addScriptTag({ content: js })
    await page.evaluate(files => {
      window.reads = 0
      window.showDirectoryPicker = async ({ mode }) => {
        if (mode !== 'read') throw new Error('Expected read access')
        const handle = {
          getDirectoryHandle: async name => name === 'eval' ? handle : undefined,
          getFileHandle: async name => ({ getFile: async () => {
            const raw = atob(files.find(([file]) => file === name)[1])
            const bytes = Uint8Array.from(raw, c => c.charCodeAt(0))
            if (name === 'metrics.jsonl' && window.reads++ === 0) {
              return new File([raw.trim().split('\n').slice(0, 3).join('\n')], name)
            }
            return new File([bytes], name)
          } }),
        }
        return handle
      }
      window.release = window.Panel.attachTraining(document.querySelector('main'))
    }, data)
    await page.locator('.gis-training-heading').click()
    await page.locator('.gis-training-row button').first().click()
    await page.locator('.gis-axis span:last-child').first().getByText('3', { exact: true }).waitFor({ timeout: 4000 })
    const last = JSON.parse(Buffer.from(data[0][1], 'base64').toString().trim().split('\n').at(-1))
    const { epoch } = last
    await page.locator('.gis-axis span:last-child').first().getByText(String(epoch), { exact: true }).waitFor({ timeout: 5000 })
    const curves = Object.keys(last).filter(key => !['epoch', 'timestamp', 'vram_mib', 'batch_size', 'tile_size'].includes(key)
      && (key !== 'mAP' || last.mAP50_95 === undefined))
    assert.equal(await page.locator('polyline').count(), curves.length)
    for (const key of curves) assert.equal(await page.locator('.gis-' + key + ' polyline').count(), 1)
    const boxes = await page.locator('rect').count()
    assert.ok(boxes > 1)
    assert.ok(await page.locator('.gis-sample img').evaluate(img => img.naturalWidth > 0))
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await page.locator('section.root').screenshot({ path: join(directory, theme + '.png') })
    await page.locator('.gis-predicted').click()
    assert.ok(await page.locator('rect').count() < boxes)
    await page.locator('aside').evaluate(el => el.removeAttribute('data-sidebar-right-open'))
    await page.locator('.gis-training').waitFor({ state: 'detached' })
    await page.evaluate(() => window.release())
    log.checks.push({ width, theme, lang, epoch, boxes, reads: await page.evaluate(() => window.reads) })
    await page.close()
  }
  assert.deepEqual([log.console, log.pageerror, log.requests], [[], [], []])
} finally {
  await browser.close()
  await writeFile(join(directory, 'qa.json'), JSON.stringify(log, null, 2) + '\n')
}
