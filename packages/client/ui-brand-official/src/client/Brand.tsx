import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import { FishLogo } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SidebarBrandMarkOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'

/**
 * Render the official mark with the presentation requested by its host surface.
 * @param props - Host-supplied mark presentation.
 * @returns the official whale mark.
 */
export function OfficialBrandMark({ size }: SidebarBrandMarkOwnerProps) {
  return <FishLogo size={size} />
}

/**
 * Render the sidebar name alongside the independently slotted mark.
 * @param props - Shared locale translation seat.
 * @returns The decorative product name.
 */
export function OfficialBrandName({ t }: { t: TranslateNS<'common'> }) {
  return <span aria-hidden="true">{t('brand.localBuild')}</span>
}
