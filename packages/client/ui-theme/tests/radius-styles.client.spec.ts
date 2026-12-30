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

function luminance(hex: string): number {
  expect(hex).toMatch(/^#[0-9a-f]{6}$/i)
  const channels = hex.slice(1).match(/../g)!.map((channel) => {
    const srgb = Number.parseInt(channel, 16) / 255
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!
}

function contrast(first: string, second: string): number {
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

  it('applies the workbench radius and contrast pairs beneath external overrides in both themes', async () => {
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
      const expectContrast = (foreground: string, background: string, minimum: number): void => {
        expect(contrast(token(foreground), token(background)), `${scheme} ${foreground} on ${background}`).toBeGreaterThanOrEqual(minimum)
      }
      for (const surface of [
        'alias-bg-base', 'specific-sidebar-fill', 'alias-bg-layer-1', 'alias-bg-layer-2', 'alias-bg-layer-3',
        'alias-bg-overlay', 'specific-input-major', 'specific-bubble', 'specific-bubble-highlight',
        'alias-markdown-code-block', 'alias-interactive-bg-hover-solid', 'specific-sidebar-nav-item-active',
      ]) {
        expectContrast('alias-label-primary', surface, 7)
        expectContrast('alias-label-secondary', surface, 7)
        for (const role of ['tertiary', 'caption', 'dimmed']) expectContrast(`alias-label-${role}`, surface, 5.5)
        expectContrast('alias-link', surface, 4.5)
        expectContrast('alias-state-business-primary', surface, 4.5)
      }
      expectContrast('alias-label-primary-foreground', 'alias-brand-primary', 7)
      expectContrast('alias-label-primary-foreground', 'alias-button-primary-hover', 7)
      expectContrast('alias-border-l4', 'specific-input-major', 3)
      expectContrast('alias-state-business-primary', 'alias-state-business-tertiary', 4.5)
      expectContrast('alias-state-success-primary', 'alias-state-success-tertiary', 4.5)
      expectContrast('alias-state-warn-label', 'alias-state-warn-tertiary', 4.5)
      expectContrast('alias-state-success-primary', 'alias-toast-bg', 3)
      expectContrast('alias-state-warn-label', 'alias-toast-bg', 3)
      for (const surface of ['alias-bg-layer-1', 'alias-bg-layer-2', 'alias-bg-overlay']) {
        for (const state of ['error', 'warn', 'success', 'idle', 'done']) {
          expectContrast(`alias-state-${state}-primary`, surface, 4.5)
        }
      }
      const canvas = luminance(token('alias-bg-base'))
      expect(luminance(token('specific-sidebar-fill'))).toBeLessThan(canvas)
      expect(luminance(token('alias-bg-layer-1'))).toBeGreaterThan(canvas)
      expect(luminance(token('alias-bg-overlay'))).toBeGreaterThan(luminance(token('alias-bg-layer-1')))
      expect(luminance(token('alias-bg-layer-3'))).toBeLessThan(luminance(token('alias-bg-layer-2')))

      const accent = '--dsw-alias-brand-primary'
      const external = { light: '#213b7b', dark: '#adc6ff' }
      const removeExternal = theme.overrideTokens('test-external', { [accent]: external })
      expect(theme.getTheme().active.tokens).toEqual({ ...active.tokens, [accent]: external[active.colorScheme] })
      removeExternal()
      expect(theme.getTheme().active.tokens).toEqual(active.tokens)
    }

    await fiber.dispose()
    expect(theme.getTheme().active.tokens).toEqual({})
  })
})
