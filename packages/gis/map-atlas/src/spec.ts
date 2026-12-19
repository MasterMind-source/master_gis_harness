/** Coverage, map frame and delivery options for a native print atlas. */
import type { InferValue } from '@deepseek-ai/dsh-tools'

const text = { type: 'string', required: true } as const
const numeric = { type: 'number', required: true } as const
const object = { type: 'object', additionalProperties: false } as const
const box = { x: numeric, y: numeric, width: numeric, height: numeric } as const
const layers = { type: 'array', items: { type: 'string' }, required: true } as const

/** Output format names accepted by the atlas exporter. */
export const atlasFormats = ['png', 'tiff', 'geotiff', 'pdf', 'svg', 'geopdf'] as const

/** Reusable value schema for page layout, overview extent and coverage-driven page selection. */
export const atlasSpecSchema = {
  ...object, properties: {
    coverageLayer: { ...text, description: 'Logical ID of the local vector coverage layer.' },
    filter: { type: 'string', description: 'Attribute comparisons using literal values and logical operators.' },
    sortField: { type: 'string', description: 'Exact coverage attribute. Omit to sort by feature ID.' },
    descending: { type: 'boolean', description: 'Sort in descending order when true.' },
    pageName: { type: 'string', description: 'Attribute, literal or concatenation expression for the page name.' },
    crs: { ...text, description: 'EPSG CRS shared by the primary and index maps.' },
    page: { ...object, required: true, properties: {
      width: numeric, height: numeric, dpi: { type: 'integer', required: true },
    } },
    main: { ...object, required: true, properties: { ...box, layers } },
    index: { ...object, required: true, properties: {
      ...box, layers, extent: { type: 'array', items: { type: 'number' }, required: true,
        description: '[xmin, ymin, xmax, ymax] in the atlas CRS. Must include the primary extents.' },
    } },
    nameFrame: { ...object, description: 'Optional page name label, positioned in millimetres.', properties: {
      ...box, fontSize: numeric,
    } },
    scale: {
      required: true,
      oneOf: [
        { ...object, properties: { mode: { ...text, const: 'margin' }, percent: numeric } },
        { ...object, properties: { mode: { ...text, const: 'fixed' }, denominator: numeric } },
      ],
    },
    formats: { type: 'array', items: { type: 'string', enum: atlasFormats }, required: true },
  },
} as const

/** Atlas page, coverage, map frame and export options. */
export type AtlasSpec = InferValue<typeof atlasSpecSchema>
/** One requested atlas file format. */
export type AtlasFormat = typeof atlasFormats[number]

/** Derive the filename for one page and export format.
 * @param index - One-based atlas page index.
 * @param format - Approved output format.
 * @returns Portable page filename matching the exporter manifest.
 */
export function atlasFilename(index: number, format: AtlasFormat): string {
  const extension = format === 'geopdf' ? 'geo.pdf' : format === 'geotiff' ? 'geo.tif' : format === 'tiff' ? 'tif' : format
  return `page-${String(index).padStart(3, '0')}.${extension}`
}
