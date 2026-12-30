import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { atRuleBlock, parseRules } from '../../../client/ui-theme/tests/stylesheet-scan.ts'
import { panelColors, workbenchTheme } from './panel-contrast.client.ts'

const css = readFileSync(new URL('../src/client/GisPreview.module.css', import.meta.url), 'utf8')
const rules = parseRules(css)

it('pairs Highlight and HighlightText on selected buttons in forced colors', () => {
  const media = atRuleBlock(css, '@media (forced-colors: active)')
  if (!media) throw new Error('Expected forced-colors styles')
  const selected = parseRules(css.slice(media.start + 1, media.end))
    .find(rule => rule.selectors.includes('.root .btn.btnActive'))
  expect(selected?.declarations).toEqual(expect.arrayContaining([
    ['background-color', 'Highlight'], ['color', 'HighlightText'], ['border-color', 'Highlight'],
    ['forced-color-adjust', 'none'],
  ]))
})

it.each(['light', 'dark'])('keeps preview, QGIS and raster colors legible in %s mode', async (scheme) => {
  const theme = await workbenchTheme()
  theme.setTheme(scheme)
  const { active } = theme.getTheme()
  expect(active.colorScheme).toBe(scheme)
  const measure = panelColors(rules, active.tokens)
  const results: string[] = []
  const check = (name: string, ratio: number, minimum = 4.5) => {
    expect(ratio, name).toBeGreaterThanOrEqual(minimum)
    results.push(`${name} ${ratio.toFixed(2)}:1`)
  }

  for (const [label, selector] of [
    ['neutral badge', '.badge'], ['CRS badge', '.badgeCrs'], ['verified / QGIS saved', '.badgeVerified'],
    ['unknown / QGIS unsaved', '.badgeUnknown'], ['danger badge', '.badgeDanger'],
    ['notice', '.notice'], ['alert', '.alert'], ['3D fallback warning', '.fallbackBox'],
    ['active control', '.btnActive'], ['primary control', '.btnPrimary'],
    ['map coordinates', '.mapHudBottomLeft'], ['map scale', '.mapScaleBar'],
  ] as const) {
    check(label, measure(selector, selector))
  }

  check('hovered primary control', measure('.btnPrimary', '.btnPrimary:hover:not(:disabled)'))
  check('sidebar metadata', measure('.muted', '.root'))
  check('card metadata / histogram label', measure('.muted', '.card'))
  check('evidence label', measure('.evidenceGrid dt', '.card'))
  check('QGIS status', measure('.qgisStatus', '.root'))
  check('field label on selected table row', measure('.fieldLabel', '.table tbody tr.tableRowSelected'))
  check('selected feature metadata', measure('.featureGrid dt', '.featureCard'))
  check('selected feature value', measure('.root', '.featureCard'))
  check('histogram bars', measure('.histogramBar', '.histogramSvg', 'fill'), 3)
  check('histogram axes', measure('.histogramAxis', '.histogramSvg', 'stroke'), 3)
  console.info(`Data Preview ${scheme} contrast | ${results.join(' · ')}`)
})
