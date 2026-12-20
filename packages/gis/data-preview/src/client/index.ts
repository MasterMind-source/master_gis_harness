/** Native Sidebar contribution for the GIS workbench preview & authorized 3D sandbox Host service. */
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import contribution from '@deepseek-ai/dsh-gis-data-preview/remote'
import { createElement } from 'react'
import type { AttachSelection } from './AttachSelection.tsx'
import { Pane } from './Pane.tsx'
import { GIS_ID, gisDefinition } from './definition.ts'
import { en, zh, type GisKey } from './locales.ts'

export { qgisClickBack } from '../click-back.ts'
export { verifiedQgisPick } from './viewer-channel.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** GIS workbench preview copy. */
    gisPreview: GisKey
  }
}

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
    const attach: AttachSelection = async (sessionId, intent, label, signal) => {
      const conversation = ctx.get('conversation') as {
        attachSelection?(id: string, label: string, nonce: string): boolean
      } | undefined
      const cancelled = () => signal.aborted
      if (!conversation?.attachSelection || cancelled()) return false
      const reply = await ctx.remote.gisDataPreview.mintSelection(sessionId, intent, signal)
      return !cancelled() && reply.ok && reply.value.ok
        && conversation.attachSelection(sessionId, label, reply.value.nonce)
    }
    const qgis = async (...args: Parameters<typeof ctx.remote.gisDataPreview.qgisFrame>) => {
      const reply = await ctx.remote.gisDataPreview.qgisFrame(...args)
      return reply.ok ? reply.value : { ok: false as const }
    }
    const qgisInteract = async (...args: Parameters<typeof ctx.remote.gisDataPreview.qgisInteract>) => {
      const reply = await ctx.remote.gisDataPreview.qgisInteract(...args)
      return reply.ok ? reply.value : { ok: false as const, code: 'UNAVAILABLE' as const }
    }
    const qgisProject = async (...args: Parameters<typeof ctx.remote.gisDataPreview.qgisProject>) => {
      const reply = await ctx.remote.gisDataPreview.qgisProject(...args)
      return reply.ok ? reply.value : { ok: false as const, code: 'UNAVAILABLE' as const }
    }
    const viewer3d = async (...args: Parameters<typeof ctx.remote.gisDataPreview.viewer3d>) => {
      const reply = await ctx.remote.gisDataPreview.viewer3d(...args)
      return reply.ok ? reply.value : { ok: false as const, code: 'INPUT_CHANGED' as const }
    }
    ctx.effect(() => ctx.sidebarRightTabs.register(gisDefinition()))
    ctx.effect(() => ctx.locale.register('gisPreview', { zh, en }))
    ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
      { name: 'sidebar.right.pane.tab', key: GIS_ID, locale: 'gisPreview' },
      props => createElement(Pane, { ...props, read, inspect, viewer3d, qgis, qgisInteract, qgisProject, attach }),
    )))
  })
}
