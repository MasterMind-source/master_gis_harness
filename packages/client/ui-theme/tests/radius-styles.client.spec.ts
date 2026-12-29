/** Shared radius choices cover controls and cards while small drawings retain their geometry. */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { stubConfigForm, TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { JSDOM } from 'jsdom'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { apply, inject, type ThemeSettings } from '../src/client/index.ts'
import { packageStylesheets, parseRules, varReferences } from './stylesheet-scan.ts'

const base = readFileSync(fileURLToPath(new URL('../src/styles/base.css', import.meta.url)), 'utf8')
const radii = new Map(parseRules(base).flatMap(rule => rule.declarations)
  .filter(([name]) => name.startsWith('--dsw-radius-')))
// Navigation markers and the 10px switch track are drawings, not control containers.
const drawings = new Map([
  ['ui-chat/src/client/chat/TurnNavigator.module.css', '.mark'],
  ['ui-trajectory/src/client/TrajectoryToolbar.module.css', '.controlTrack'],
])

/**
 * Find finite component radii that bypass the theme or reference an absent radius token.
 * @param css - Component stylesheet text.
 * @returns Selector and declaration pairs that need a shared token.
 */
function unscaledRadii(css: string): string[] {
  return parseRules(css).flatMap(rule => rule.declarations
    .filter(([property]) => /^border(?:-[\w-]+)?-radius$/.test(property) || /^--dsl-.*radius$/.test(property))
    .filter(([, value]) => [...value.matchAll(/\b(\d+(?:\.\d+)?)px\b/g)]
      .some(([, number]) => Number(number) > 4 && Number(number) < 99)
      || varReferences(value).some(name => name.startsWith('--dsw-radius-') && !radii.has(name)))
    .map(([property, value]) => `${rule.selectors.join(', ')}: ${property}: ${value}`))
}

function contrast(first: string, second: string): number {
  const luminance = (hex: string): number => {
    const channels = hex.slice(1).match(/../g)!.map((channel) => {
      const srgb = Number.parseInt(channel, 16) / 255
      return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!
  }
  const a = luminance(first)
  const b = luminance(second)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

describe('component radius scale', () => {
  it('rejects local radii and misspelled tokens while accepting drawing details and full-round shapes', () => {
    expect(unscaledRadii('.button { border-radius: 14px; }')).toHaveLength(1)
    expect(unscaledRadii('.card { border-top-left-radius: 18px; }')).toHaveLength(1)
    expect(unscaledRadii('.card { --dsl-code-block-border-radius: 12px; }')).toHaveLength(1)
    expect(unscaledRadii('.card { border-radius: var(--dsw-radius-missing); }')).toHaveLength(1)
    expect(unscaledRadii('.card { border-radius: var(--dsw-radius-xl); }')).toEqual([])
    expect(unscaledRadii('.dot { border-radius: 2px; } .circle { border-radius: 50%; } .pill { border-radius: 999px; }')).toEqual([])
  })

  it('keeps client component radii on the shared scale with exact package-owned exceptions', () => {
    const exceptions = JSON.parse(readFileSync(new URL('./expected/radius-exceptions.expected.json', import.meta.url), 'utf8')) as Record<string, string[]>
    const failures = Object.fromEntries(packageStylesheets()
      .filter(file => file.includes('/packages/client/') && file.includes('/src/') && !file.includes('/src/styles/'))
      .map((file): [string, string[]] => {
        const drawing = [...drawings].find(([suffix]) => file.endsWith(suffix))?.[1]
        const radii = unscaledRadii(readFileSync(file, 'utf8'))
          .filter(failure => drawing === undefined || !failure.startsWith(`${drawing}:`))
        return [file.slice(file.indexOf('/packages/client/') + '/packages/client/'.length), radii]
      }).filter(([, radii]) => radii.length > 0))
    expect(failures).toEqual(exceptions)
  })

  it('applies the workbench radius and contrast pairs through both themes and retracts the layer on unload', async () => {
    const { window } = new JSDOM()
    const ctx = new Context()
    vi.stubGlobal('document', window.document)
    vi.stubGlobal('DOMParser', window.DOMParser)
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      vi.unstubAllGlobals()
      window.close()
    })
    const host = stubConfigForm<ThemeSettings>()
    ctx.provide('configForms', { get: () => host.scope })
    ctx.provide('locale', new LocaleRuntime(ctx))
    new TestRemote(ctx)
    await ctx.plugin(SlotRegistry).await()
    const fiber = ctx.plugin({ apply, inject })
    await fiber.await()

    const theme = ctx.theme
    for (const scheme of ['light', 'dark']) {
      theme.setTheme(scheme)
      const { active } = theme.getTheme()
      expect(active.colorScheme).toBe(scheme)
      for (const size of ['sm', 'md', 'lg', 'xl', 'panel']) {
        const [radius] = varReferences(active.tokens[`--dsw-radius-${size}`] ?? '')
        expect(radii.get(radius!)).toBe('6px')
      }

      const token = (name: string): string => active.tokens[`--dsw-${name}`] ?? ''
      const primary = token('alias-label-primary')
      const caption = token('alias-label-caption')
      const accent = token('alias-state-business-primary')
      const foreground = token('alias-label-primary-foreground')
      for (const surface of ['alias-bg-base', 'specific-sidebar-fill', 'specific-input-major', 'specific-bubble', 'alias-markdown-code-block']) {
        const background = token(surface)
        expect(contrast(primary, background), surface).toBeGreaterThanOrEqual(7)
        expect(contrast(caption, background), surface).toBeGreaterThanOrEqual(4.5)
        expect(contrast(accent, background), surface).toBeGreaterThanOrEqual(4.5)
      }
      expect(contrast(foreground, token('alias-brand-primary'))).toBeGreaterThanOrEqual(7)
      expect(contrast(foreground, token('alias-button-primary-hover'))).toBeGreaterThanOrEqual(7)
      expect(contrast(token('alias-border-l4'), token('specific-input-major'))).toBeGreaterThanOrEqual(3)
      const error = token('alias-state-error-primary')
      expect(contrast(error, token('alias-bg-layer-1')), `${scheme} changed-files delete count`).toBeGreaterThanOrEqual(4.5)
      expect(contrast(error, token('alias-bg-layer-2')), `${scheme} welcome dialog error`).toBeGreaterThanOrEqual(4.5)
    }

    await fiber.dispose()
    expect(theme.getTheme().active.tokens).toEqual({})
  })
})
