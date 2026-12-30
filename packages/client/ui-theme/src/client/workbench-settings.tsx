/** General settings rows and root styling attributes for GIS workbench appearance. */
import type { Context } from '@deepseek-ai/cordis'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import {
  THEME_PRESET_ATTRIBUTE, THEME_PRESETS, WORKBENCH_DENSITIES, WORKBENCH_DENSITY_ATTRIBUTE,
  WORKBENCH_DENSITY_VARIABLES, type ThemePreset, type WorkbenchDensity,
} from '../theme-settings.ts'
import type { ThemeRuntime, WorkbenchThemeSnapshot } from './index.ts'
import css from './workbench-settings.module.css'

const NS = 'settings.theme.workbench'
const en = {
  'preset.title': 'Theme preset',
  'preset.cartographic-classic': 'Cartographic Classic',
  'preset.warm-survey': 'Warm Survey',
  'preset.high-contrast-field': 'High-Contrast Field',
  'density.title': 'Workbench density',
  'density.compact': 'Compact',
  'density.default': 'Default',
  'density.comfortable': 'Comfortable',
}
type WorkbenchKey = keyof typeof en

const zh = {
  'preset.title': '主题预设',
  'preset.cartographic-classic': '经典制图',
  'preset.warm-survey': '暖色测绘',
  'preset.high-contrast-field': '高对比野外',
  'density.title': '工作台密度',
  'density.compact': '紧凑',
  'density.default': '默认',
  'density.comfortable': '宽松',
} satisfies Record<WorkbenchKey, string>

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** GIS workbench palette and density settings. */
    [NS]: WorkbenchKey
  }
}

const DENSITY_SCALES = {
  compact: { spacing: '0.75', font: '0.95' },
  default: { spacing: '1', font: '1' },
  comfortable: { spacing: '1.25', font: '1.05' },
} satisfies Record<WorkbenchDensity, Record<keyof typeof WORKBENCH_DENSITY_VARIABLES, string>>

const PRESET_OPTIONS = THEME_PRESETS.map(value => ({ value, key: `preset.${value}` as const }))
const DENSITY_OPTIONS = WORKBENCH_DENSITIES.map(value => ({ value, key: `density.${value}` as const }))

interface WorkbenchRowInjected {
  hooks: { workbenchTheme: ObservableSnapshot<WorkbenchThemeSnapshot> }
  field: 'preset' | 'density'
  setPreset(preset: ThemePreset): void
  setDensity(density: WorkbenchDensity): void
}

function WorkbenchRow({ t, useWorkbenchTheme, field, setPreset, setDensity }:
  PropsRuntime<'settings.general.item'> & PropsLocale<typeof NS> & InjectFace<WorkbenchRowInjected>) {
  const current = useWorkbenchTheme(snapshot => snapshot[field])
  const choices = field === 'preset' ? PRESET_OPTIONS : DENSITY_OPTIONS
  return (
    <label className={css.row}>
      <span>{t(`${field}.title`)}</span>
      <select className={css.select} value={current} onChange={(event) => {
        const value = event.currentTarget.value
        if (field === 'preset') {
          const preset = THEME_PRESETS.find(choice => choice === value)
          if (preset !== undefined) setPreset(preset)
        } else {
          const density = WORKBENCH_DENSITIES.find(choice => choice === value)
          if (density !== undefined) setDensity(density)
        }
      }}>
        {choices.map(({ value, key }) => <option key={value} value={value}>
          {t(key)}
        </option>)}
      </select>
    </label>
  )
}

/**
 * Mount live workbench selectors into General settings and project the selected values to the root.
 * @param ctx - theme plugin scope and owner of the registrations.
 * @param theme - runtime that owns the persisted selections.
 */
export function installWorkbenchSettings(ctx: Context, theme: ThemeRuntime): void {
  const workbenchTheme: ObservableSnapshot<WorkbenchThemeSnapshot> = {
    getSnapshot: () => theme.getTheme(),
    subscribe: listener => ctx.on('theme/change', listener),
  }

  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'ui-theme: workbench settings dictionaries')
  for (const [field, id, order] of [
    ['preset', 'theme-preset', 12],
    ['density', 'workbench-density', 13],
  ] as const) {
    ctx.slots.inject('settings.general.item', () => ctx.slots.register({
      name: 'settings.general.item',
      id,
      order,
      locale: NS,
      inject: (): WorkbenchRowInjected => ({
        field,
        hooks: { workbenchTheme },
        setPreset: (preset) => { theme.setPreset(preset) },
        setDensity: (density) => { theme.setDensity(density) },
      }),
    }, WorkbenchRow))
  }

  if (typeof document === 'undefined') return
  const root = document.documentElement
  ctx.effect(() => {
    const render = (): void => {
      const { preset, density } = theme.getTheme()
      const scales = DENSITY_SCALES[density]
      root.setAttribute(THEME_PRESET_ATTRIBUTE, preset)
      root.setAttribute(WORKBENCH_DENSITY_ATTRIBUTE, density)
      root.style.setProperty(WORKBENCH_DENSITY_VARIABLES.spacing, scales.spacing)
      root.style.setProperty(WORKBENCH_DENSITY_VARIABLES.font, scales.font)
    }
    render()
    const off = workbenchTheme.subscribe(render)
    return () => {
      off()
      root.removeAttribute(THEME_PRESET_ATTRIBUTE)
      root.removeAttribute(WORKBENCH_DENSITY_ATTRIBUTE)
      for (const variable of Object.values(WORKBENCH_DENSITY_VARIABLES)) root.style.removeProperty(variable)
    }
  }, 'ui-theme: workbench appearance attributes')
}
