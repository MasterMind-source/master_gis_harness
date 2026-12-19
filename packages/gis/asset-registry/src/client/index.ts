/** Hot-plug the Assets tab while the authenticated Host registry is mounted. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { IconArchiveOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import contribution from '@deepseek-ai/dsh-gis-asset-registry/remote'
import { Pane, type AssetsInjected } from './Pane.tsx'
import { readInventory, runAssetAction } from './actions.ts'
import { en, zh, type AssetLabel } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Assets tab labels and diagnostics. */
    gisAssets: AssetLabel
  }
}

const id = '@deepseek-ai/dsh-gis-asset-registry'

/** Client services that own registration, localization and Remote access. */
export const inject = ['slots', 'locale', 'sidebarRightTabs', 'remote']

/**
 * Register the Assets page by kind in the right-sidebar guide while the Host namespace is available.
 * @param ctx - Client registries and authenticated Remote facade.
 * @returns A promise that resolves after mounting the Remote contribution.
 */
export async function apply(ctx: Context): Promise<void> {
  const dispose = await ctx.remote.$mount(contribution)
  ctx.effect(() => dispose)
  ctx.inject(['remote.gisAssetRegistry'], (ctx) => {
    const t = ctx.locale.bind('gisAssets')
    ctx.effect(() => ctx.locale.register('gisAssets', { en, zh }))
    ctx.effect(() => ctx.sidebarRightTabs.register({
      id, kind: 'gis-assets', title: () => t('title'),
      guide: [{ id: 'assets', order: 30, title: () => t('title'), description: () => t('description'), icon: IconArchiveOutlineRegular }],
    }))
    ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
      { name: 'sidebar.right.pane.tab', key: id, locale: 'gisAssets',
        inject: (): AssetsInjected => ({
          read: () => readInventory(ctx.remote.gisAssetRegistry),
          execute: command => runAssetAction(ctx.remote.gisAssetRegistry, command),
        }) },
      Pane,
    )))
  })
}
