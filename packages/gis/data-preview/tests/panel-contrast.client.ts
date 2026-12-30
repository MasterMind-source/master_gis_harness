/** Read the browser workbench palette and measure the colors used by GIS panel styles. */
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { stubConfigForm, TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import { apply, inject, type ThemeSettings, type ThemeTokens } from '@deepseek-ai/dsh-client-ui-theme/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { JSDOM } from 'jsdom'
import { expect, onTestFinished, vi } from 'vitest'
import type { CssRule } from '../../../client/ui-theme/tests/stylesheet-scan.ts'

/** @returns The browser workbench theme, disposed when the test finishes. */
export async function workbenchTheme() {
  const dom = typeof document === 'undefined' ? new JSDOM() : undefined
  if (dom) {
    vi.stubGlobal('document', dom.window.document)
    vi.stubGlobal('DOMParser', dom.window.DOMParser)
  }
  const ctx = new Context()
  const host = stubConfigForm<ThemeSettings>()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    if (dom) {
      vi.unstubAllGlobals()
      dom.window.close()
    }
  })
  ctx.provide('configForms', { get: () => host.scope })
  ctx.provide('locale', new LocaleRuntime(ctx))
  new TestRemote(ctx)
  await ctx.plugin(SlotRegistry).await()
  await ctx.plugin({ apply, inject }).await()
  return ctx.theme
}

function luminance(hex: string): number {
  expect(hex).toMatch(/^#[0-9a-f]{6}$/i)
  const [r, g, b] = [1, 3, 5].map((start) => {
    const channel = Number.parseInt(hex.slice(start, start + 2), 16) / 255
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}

/**
 * Measure the WCAG contrast of opaque sRGB colors.
 * @param ink - Foreground color as a six-digit hex value.
 * @param fill - Background color as a six-digit hex value.
 * @returns The ratio before rounding.
 */
export function contrast(ink: string, fill: string): number {
  const light = luminance(ink)
  const dark = luminance(fill)
  return (Math.max(light, dark) + 0.05) / (Math.min(light, dark) + 0.05)
}

/**
 * Measure target CSS declarations against the active theme.
 * @param rules - Parsed panel declarations.
 * @param tokens - Theme overrides for the selected color scheme.
 * @returns A contrast check for foreground and surface selectors in cascade order.
 */
export function panelColors(rules: CssRule[], tokens: ThemeTokens) {
  // List selectors from the most specific declaration to the inherited surface.
  const color = (property: string, selectors: string | readonly string[]) => {
    for (const selector of typeof selectors === 'string' ? [selectors] : selectors) {
      const values = rules.filter(rule => rule.selectors.includes(selector))
        .flatMap(rule => rule.declarations.filter(([name]) => name === property).map(([, value]) => value))
      const value = values.at(-1)
      if (value === undefined) continue
      const token = /^var\((--[\w-]+)\)$/.exec(value)?.[1]
      return token ? tokens[token] ?? '' : value
    }
    throw new Error(`Missing ${property} on ${selectors}`)
  }

  return (ink: Parameters<typeof color>[1], surface: Parameters<typeof color>[1], inkProperty = 'color') =>
    contrast(color(inkProperty, ink), color('background', surface))
}
