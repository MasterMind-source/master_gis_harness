/** Native Sidebar contribution for the GIS preview Host service. */
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import contribution from '@deepseek-ai/dsh-gis-data-preview/remote'
import { createElement } from 'react'
import { Pane } from './Pane.tsx'
import { GIS_ID, gisDefinition } from './definition.ts'
import { en, zh, type GisKey } from './locales.ts'
declare module '@deepseek-ai/dsh-client-ui-slots' { interface LocaleNamespaceMap { /** GIS preview copy. */ gisPreview: GisKey } }
export const inject = ['slots', 'locale', 'sidebarRightTabs', 'remote']
/** @param ctx - native Client registries and authenticated Remote. */
export async function apply(ctx: Context): Promise<void> {
  const dispose = await ctx.remote.$mount(contribution)
  ctx.effect(() => dispose)
  ctx.inject(['remote.gisDataPreview'], (ctx) => {
    const read = async (...args: Parameters<typeof ctx.remote.gisDataPreview.preview>) => {
      const reply = await ctx.remote.gisDataPreview.preview(...args)
      return reply.ok ? reply.value : { ok: false as const, code: 'READ_FAILED' }
    }
    const inspect = async (...args: Parameters<typeof ctx.remote.gisDataPreview.inspect>) => {
      const reply = await ctx.remote.gisDataPreview.inspect(...args)
      return reply.ok ? reply.value : { ok: false as const, code: 'READ_FAILED' }
    }
    ctx.effect(() => ctx.sidebarRightTabs.register(gisDefinition()))
    ctx.effect(() => ctx.locale.register('gisPreview', { zh, en }))
    ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
      { name: 'sidebar.right.pane.tab', key: GIS_ID, locale: 'gisPreview' },
      props => createElement(Pane, { ...props, read, inspect }),
    )))
  })
}
