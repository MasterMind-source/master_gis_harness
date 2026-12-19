/** Label placement, typography and preview schemas. */
import type { InferValue } from '@deepseek-ai/dsh-tools'
import { cartographyLayerSchema } from './cartography-session.ts'

const text = { type: 'string', required: true } as const
const numeric = { type: 'number', required: true } as const
const object = { type: 'object', additionalProperties: false } as const
const paint = { ...object, properties: { color: text, widthMm: numeric } } as const

const labelProperties = {
  field: { ...text, description: 'Exact attribute field containing label text.' },
  placement: { ...text, enum: ['point', 'line', 'curved', 'polygon'] },
  priority: { ...numeric, description: 'Placement priority from 0 to 10.' },
  spacingMm: { ...numeric, description: 'Minimum clearance around each label in millimetres.' },
  distanceMm: { type: 'number', description: 'Label offset from points or lines in millimetres.' },
  repeatMm: { type: 'number', description: 'Distance between repeated line labels in millimetres.' },
  fonts: { type: 'array', items: { type: 'string' }, description: 'Preferred installed font families in order.' },
  sizePt: { ...numeric, description: 'Label font size in points.' },
  color: { ...text, description: 'Text color as #RRGGBB.' },
  halo: { ...paint, description: 'Text buffer color and width in millimetres.' },
  wrap: { type: 'string', description: 'Single character treated as a line break.' },
  background: { ...paint, description: 'Rectangular fill color and text padding in millimetres.' },
  callout: { ...paint, description: 'Simple line callout color and stroke width in millimetres.' },
} as const

/** A single field label style. */
export const labelStyleSchema = { ...object, properties: labelProperties } as const

/** A vector layer with a field style, ordered rules, reusable QML, or obstacle-only settings. */
export const labelingLayerSchema = {
  ...object,
  properties: {
    ...cartographyLayerSchema.properties,
    labels: labelStyleSchema,
    rules: { type: 'array', items: { ...object, properties: {
      ...labelProperties,
      filter: { ...text, description: 'Literal attribute predicate or final ELSE.' },
    } } },
    obstacleWeight: { ...numeric, description: 'Feature obstacle weight from 0 (off) to 2.' },
  },
} as const

/** Preview viewport in an EPSG CRS, with pixel dimensions and DPI. */
export const labelPreviewSchema = { ...object, required: true, properties: {
  crs: text, extent: { type: 'array', items: { type: 'number' }, required: true },
  width: { type: 'integer', required: true }, height: { type: 'integer', required: true },
  dpi: { type: 'integer', required: true },
} } as const

/** Label style supported by the portable QML profile. */
export type LabelStyle = InferValue<typeof labelStyleSchema>
/** Layer binding and requested native label settings. */
export type LabelingLayer = InferValue<typeof labelingLayerSchema>
/** Preview viewport type used by upstream map production. */
export type LabelPreview = InferValue<typeof labelPreviewSchema>
