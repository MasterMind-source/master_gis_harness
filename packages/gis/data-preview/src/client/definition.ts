import type { SidebarRightTabDefinition } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { parseFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
/** Stable owner identifier for the GIS preview Sidebar tab. */
export const GIS_ID = '@deepseek-ai/dsh-gis-data-preview'
/**
 * Only native Session file addresses of the supported formats override the text fallback.
 * @returns The GIS preview tab definition with format and Session-scope admission.
 */
export function gisDefinition(): SidebarRightTabDefinition {
  return {
    id: GIS_ID, kind: 'gis-preview', patterns: ['dsh-resource://file/[\\s\\S]+'], priority: 'extension',
    canOpen: (address) => { const file = parseFileAddress(address); return file?.scope === 'session' && /\.(gpkg|geojson|fgb|png|jpe?g|tiff?)$/i.test(file.path) },
    title: (address) => { const file = parseFileAddress(address); return file?.path.split('/').pop() ?? address },
  }
}
