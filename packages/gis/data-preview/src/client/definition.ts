import type { SidebarRightTabDefinition } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { parseFileAddress } from '@deepseek-ai/dsh-util-workspace-path'

/** Stable owner identifier for the GIS preview Sidebar tab. */
export const GIS_ID = '@deepseek-ai/dsh-gis-data-preview'

const supportedFormat = /\.(qgz|gpkg|geojson|fgb|png|jpe?g|tiff?)$/i
const authorized3dViewer = /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/viewer\.html$/u

function stripQuery(address: string): string {
  return address.split(/[?#]/u)[0] ?? address
}

function hasTraversalSegment(path: string): boolean {
  return path.split(/[\\/]/u).some(seg => seg === '..')
}

/**
 * Native Session GIS datasets, static images, and authorized 3D viewer artifacts open in the GIS workbench tab.
 * @returns The GIS preview tab definition with format and Session-scope admission.
 */
export function gisDefinition(): SidebarRightTabDefinition {
  return {
    id: GIS_ID,
    kind: 'gis-preview',
    patterns: ['dsh-resource://file/[\\s\\S]+'],
    priority: 'extension',
    canOpen: (address) => {
      const file = parseFileAddress(stripQuery(address))
      return file?.scope === 'session'
        && !hasTraversalSegment(file.path)
        && (supportedFormat.test(file.path) || authorized3dViewer.test(file.path))
    },
    title: (address) => {
      const file = parseFileAddress(stripQuery(address))
      return file?.path.split('/').pop() ?? address
    },
  }
}
