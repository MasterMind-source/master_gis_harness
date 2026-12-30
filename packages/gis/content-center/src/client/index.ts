/** Register the owner inventory in the right Sidebar and Session header. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-resources/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { IconArchiveOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import contribution from '@deepseek-ai/dsh-gis-content-center/remote'
import type { GisContentInventory } from '../types.ts'
import { bindContentActions } from './actions.ts'
import { inventoryAddress, tabKind } from './inventory.ts'
import { Pane, StatusPill } from './Pane.tsx'
import { en, namespace, zh } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightTabParamsMap {
    /** Exact Launcher pack ID to reveal in the selected Session's content center. */
    'gis-content-center': { readonly packId?: string }
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface ResourceProtocolMap {
    /** One Session's read-only owner inventory, shared by the pane and header. */
    'gis-content': GisContentInventory
  }
}

const id = '@deepseek-ai/dsh-gis-content-center'

/** Client service dependencies for slots, navigation and owner operations. */
export const inject = ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs', 'remote', 'resources']

/**
 * Mount the generated Remote namespace and register the sidebar page and its header shortcut.
 * @param ctx - Client plugin context.
 * @returns Completion of Remote contribution mounting.
 */
export async function apply(ctx: Context): Promise<void> {
  const dispose = await ctx.remote.$mount(contribution)
  ctx.effect(() => dispose)
  ctx.inject(['remote.gisContentCenter'], (ctx) => {
    const t = ctx.locale.bind(namespace)
    const pendingRefresh = new Map<string, () => Promise<void>>()

    ctx.effect(() => ctx.resources.register({
      protocol: 'gis-content',
      async *open(address, { signal }) {
        const match = /^dsh-resource:\/\/gis-content\/([^/?#]+)$/u.exec(address)
        if (!match?.[1]) return
        let sessionId: SessionId
        try {
          sessionId = SessionId(decodeURIComponent(match[1]))
        } catch (_invalidAddress) {
          return
        }
        let wake = Promise.withResolvers<void>()
        let queued: PromiseWithResolvers<void> | undefined
        const refresh = () => {
          queued ??= Promise.withResolvers<void>()
          wake.resolve()
          return queued.promise
        }
        const abort = () => { wake.resolve() }
        const active = () => !signal.aborted
        pendingRefresh.set(address, refresh)
        signal.addEventListener('abort', abort, { once: true })
        try {
          while (active()) {
            const current = queued
            queued = undefined
            wake = Promise.withResolvers<void>()
            try {
              const result = await ctx.remote.gisContentCenter.listContent(sessionId)
              if (!active()) return
              yield result
            } finally {
              current?.resolve()
            }
            if (active()) await wake.promise
          }
        } finally {
          queued?.resolve()
          signal.removeEventListener('abort', abort)
          if (pendingRefresh.get(address) === refresh) pendingRefresh.delete(address)
        }
      },
    }))

    ctx.effect(() => ctx.locale.register(namespace, { en, zh }))
    ctx.effect(() => ctx.sidebarRightTabs.register({
      id, kind: tabKind, title: () => t('title'),
      guide: [{ id: tabKind, order: 35, title: () => t('title'), description: () => t('description'), icon: IconArchiveOutlineRegular }],
    }))
    ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab', key: id, locale: namespace,
      inject: sessionId => ({
        refresh: async () => pendingRefresh.get(inventoryAddress(sessionId))?.(),
        actions: bindContentActions(sessionId, ctx.remote.gisContentCenter,
          () => ctx.get('remote')?.gisAssetRegistry),
      }),
    }, Pane))
    ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
      name: 'conversation.session.header.actions', id: tabKind, order: 30, locale: namespace,
      inject: () => ({ openTab: ctx.sidebarRight.openTab.bind(ctx.sidebarRight) }),
    }, StatusPill))
  })
}
