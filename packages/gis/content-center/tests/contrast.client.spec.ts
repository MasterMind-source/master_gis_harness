import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { atRuleBlock, parseRules } from '../../../client/ui-theme/tests/stylesheet-scan.ts'
import { packs, presets } from '../src/catalog.generated.ts'
import { panelColors, workbenchTheme } from '../../data-preview/tests/panel-contrast.client.ts'

const stylesheet = new URL('../src/client/Pane.module.css', import.meta.url)
const css = readFileSync(stylesheet, 'utf8')

it.each(['light', 'dark'])('keeps Content Center and header statuses legible in %s mode', async (scheme) => {
  const theme = await workbenchTheme()
  theme.setTheme(scheme)
  const { active } = theme.getTheme()
  expect(active.colorScheme).toBe(scheme)
  const measure = panelColors(parseRules(css), active.tokens)
  const results: string[] = []

  for (const [name, ink, surface] of [
    ['neutral badge / count', '.badge', '.badge'],
    ['ready badge', ".badge[data-health='ready']", ".badge[data-health='ready']"],
    ['affirmed badge', ".badge[data-affirmed='true']", ".badge[data-affirmed='true']"],
    ['timing badge', '.badge[data-timing]', '.badge[data-timing]'],
    ['degraded badge / count', ".badge[data-health='degraded']", ".badge[data-health='degraded']"],
    ['blocked badge / count', ".badge[data-health='blocked']", ".badge[data-health='blocked']"],
    ['header pill', ['.pill', '.category'], ['.pill', '.category']],
    ['hovered header pill', ['.pill', '.category'], '.pill:hover'],
    ['active category', ".category[aria-pressed='true']", ".category[aria-pressed='true']"],
    ['revision', '.revision', '.pane'],
    ['catalog search', '.field > input', '.field > input'],
    ['catalog filters', '.field > select', '.field > select'],
    ['catalog field labels', '.field', '.pane'],
    ['card metadata', '.metadata dt', '.card'],
    ['detail metadata', '.metadata dt', '.detail'],
    ['notice', '.notice', '.notice'],
    ['error notice', ".notice[role='alert']", ".notice[role='alert']"],
  ] as const) {
    const ratio = measure(ink, surface)
    expect(ratio, name).toBeGreaterThanOrEqual(4.5)
    results.push(`${name} ${ratio.toFixed(2)}:1`)
  }

  console.info(`Content Center ${scheme} contrast | ${results.join(' · ')}`)
})

it('lays out category actions and metadata in the available space at 390px', () => {
  const pane = parseRules(css).find(rule => rule.selectors.includes('.pane'))
  expect(pane?.declarations).toContainEqual(['container-type', 'inline-size'])
  const narrow = atRuleBlock(css, '@container (max-width: 390px)')!
  const rules = parseRules(css.slice(narrow.start + 1, narrow.end))
  expect(rules.find(rule => rule.selectors.includes('.categories'))?.declarations)
    .toContainEqual(['grid-template-columns', 'repeat(2, minmax(0, 1fr))'])
  expect(rules.find(rule => rule.selectors.includes('.metadata > div'))?.declarations)
    .toContainEqual(['grid-template-columns', 'minmax(0, 1fr)'])
})

it('projects all compiled Launcher packs and agent presets without metadata drift', () => {
  const script = fileURLToPath(new URL('../scripts/project-catalog.mjs', import.meta.url))
  execFileSync(process.execPath, [script, '--check'])
  expect(new Set(packs.map(({ id }) => id)).size).toBe(20)
  expect(new Set(presets.map(({ id }) => id)).size).toBe(5)
})
