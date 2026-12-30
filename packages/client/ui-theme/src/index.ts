/** Host registration for the browser theme preference and pre-plugin palette. */
import type {} from '@deepseek-ai/dsh-settings'

import type { Volatile } from '@deepseek-ai/cordis'
import type { ThemePreference, ThemePreset, WorkbenchDensity } from './theme-settings.ts'
import z from '@deepseek-ai/schemastery'

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { bootThemeInjections } from './boot-theme.ts'
import {
  DEFAULT_PREFERENCE, DEFAULT_THEME_PRESET, DEFAULT_WORKBENCH_DENSITY, FONT_SIZE_SPECS, fontSizeSchema,
  THEME_PREFERENCES, THEME_PRESETS, WORKBENCH_DENSITIES,
} from './theme-settings.ts'

export {
  DEFAULT_FONT_SIZE, DEFAULT_PREFERENCE, DEFAULT_THEME_PRESET, DEFAULT_WORKBENCH_DENSITY,
  FONT_SIZE_FIELD, FONT_SIZE_MAX, FONT_SIZE_MIN, THEME_PREFERENCE_FIELD, THEME_PREFERENCES,
  THEME_PRESET_ATTRIBUTE, THEME_PRESET_FIELD, THEME_PRESETS, THEME_SETTINGS_NAMESPACE,
  WORKBENCH_DENSITIES, WORKBENCH_DENSITY_ATTRIBUTE, WORKBENCH_DENSITY_FIELD, WORKBENCH_DENSITY_VARIABLES,
  type ThemePreference, type ThemePreset, type ThemeSettings, type WorkbenchDensity,
} from './theme-settings.ts'

/** Runtime preferences projected to the browser. */
export interface Config {
  /** Browser palette preference. */
  preference: Volatile<ThemePreference>
  /** GIS palette choice, resolved by the browser theme runtime. */
  preset?: Volatile<ThemePreset>
  /** Workbench density choice, resolved by the browser theme runtime. */
  density?: Volatile<WorkbenchDensity>
  /** Browser font size in pixels. */
  fontSize: Volatile<number>
  /** Code-block font size in pixels. */
  codeFontSize: Volatile<number>
  /** Sidebar terminal font size in pixels. */
  terminalFontSize: Volatile<number>
  /** Interface and body text font list; `''` keeps the built-in stack. */
  textFontFamily: Volatile<string>
  /** Code font list; `''` keeps the built-in stack. */
  codeFontFamily: Volatile<string>
  /** Sidebar terminal font list; `''` keeps the built-in stack. */
  terminalFontFamily: Volatile<string>
}

/** Live theme and typography preferences. */
export const Config = z.object({
  preference: z.union([...THEME_PREFERENCES]).default(DEFAULT_PREFERENCE).volatile(),
  preset: z.union([...THEME_PRESETS]).default(DEFAULT_THEME_PRESET).volatile(),
  density: z.union([...WORKBENCH_DENSITIES]).default(DEFAULT_WORKBENCH_DENSITY).volatile(),
  fontSize: fontSizeSchema(FONT_SIZE_SPECS.text).volatile(),
  codeFontSize: fontSizeSchema(FONT_SIZE_SPECS.code).volatile(),
  terminalFontSize: fontSizeSchema(FONT_SIZE_SPECS.terminal).volatile(),
  textFontFamily: z.string().default('').volatile(),
  codeFontFamily: z.string().default('').volatile(),
  terminalFontFamily: z.string().default('').volatile(),
})

/** Supply the current palette before browser plugins start.
 * @param ctx Host plugin context.
 * @param config Validated live theme preferences.
 */
export function apply(ctx: Context, config: Config): void {
  ctx.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  ctx.on('webserver/index-inject', (table) => {
    table.push(...bootThemeInjections(config.preference.get(), {
      text: config.fontSize.get(),
      code: config.codeFontSize.get(),
      terminal: config.terminalFontSize.get(),
    }, {
      text: config.textFontFamily.get(),
      code: config.codeFontFamily.get(),
      terminal: config.terminalFontFamily.get(),
    }))
  }, { prepend: true })
}
