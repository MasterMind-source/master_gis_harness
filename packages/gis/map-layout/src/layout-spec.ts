/** Tool fields for portable print layouts and workspace layer bindings. */
import type { InferValue } from '@deepseek-ai/dsh-tools'

const text = { type: 'string', required: true } as const
const number = { type: 'number', required: true } as const
const integer = { type: 'integer', required: true } as const
const array = { type: 'array', items: { type: 'string' }, required: true } as const
const point = { x: number, y: number } as const
const rect = { ...point, width: number, height: number } as const
const object = { type: 'object', additionalProperties: false } as const
const boxed = { ...object, properties: rect } as const
const label = { ...object, properties: {
  ...rect,
  text: { ...text, description: 'One printable line of up to 256 characters. Use a box wide enough for the full line.' },
  fontSize: { ...number, description: 'Font size from 5 to 48 points.' },
} } as const

/** Rebind a logical layer ID to a local dataset and optional verified QML. */
export const layoutLayerSchema = { ...object, properties: {
  id: text, title: text, source: { ...text, description: 'Local .gpkg, .geojson or .tif/.tiff file.' },
  layerName: { type: 'string', description: 'Exact feature table for GeoPackage inputs.' },
  style: { type: 'string', description: 'Optional workspace-relative QML from map.styling.export.' },
} } as const

/** Portable layout coordinates in millimetres and frame extents in the declared EPSG CRS. */
export const layoutSpecSchema = { ...object, properties: {
  page: { ...boxed, required: true, properties: { width: number, height: number, dpi: integer } },
  frames: { type: 'array', required: true, items: { ...object, properties: {
    ...rect, id: text, role: { ...text, enum: ['primary', 'inset'] }, layers: array,
    crs: { ...text, description: 'EPSG code for this frame, e.g. EPSG:32650.' },
    extent: { type: 'array', items: { type: 'number' }, required: true, description: '[xmin, ymin, xmax, ymax] in the frame CRS.' },
    rotation: { type: 'number', description: 'Map rotation in degrees.' },
    grid: { ...object, properties: { intervalX: number, intervalY: number, annotations: { type: 'boolean' } } },
  } } },
  title: { ...label, required: true },
  metadata: label,
  legend: { ...object, properties: { ...rect, title: text } },
  scaleBar: { ...boxed, description: 'Reserved rectangle for a metric scale bar linked to the primary frame.' },
  northArrow: { ...boxed, description: 'Reserved rectangle for a grid-north arrow linked to primary map rotation.' },
  neatline: boxed,
} } as const

/** Workspace layer bindings for layout rendering and QPT import. */
export type LayoutLayer = InferValue<typeof layoutLayerSchema>
/** Frame and page specification stored in the portable QPT. */
export type LayoutSpec = InferValue<typeof layoutSpecSchema>
