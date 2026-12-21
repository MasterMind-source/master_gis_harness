/** Model fields and artifact records for the unified cartography export. */
import type { AtlasFormat, AtlasSpec } from '@deepseek-ai/dsh-gis-map-atlas'
import { labelingLayerSchema } from '@deepseek-ai/dsh-gis-map-labeling'
import { layoutSpecSchema } from '@deepseek-ai/dsh-gis-map-layout'
import { cartographyReceiptFields, layerStyleSchema } from '@deepseek-ai/dsh-gis-map-styling'
import type { InferValue } from '@deepseek-ai/dsh-tools'
import { visualQaOptions, visualQaSchema } from './visual-qa.ts'

const text = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const
const number = { type: 'number', required: true } as const
const object = { type: 'object', additionalProperties: false } as const
const snapshot = { revision: integer, layerId: text, dataDigest: text } as const
const fid = { oneOf: [{ type: 'integer' }, { type: 'string' }] } as const
const assetRef = { ...object, properties: {
  assetId: { type: 'string' }, asset_id: { type: 'string' }, version: { type: 'string' },
  snapshotDigest: { type: 'string' }, snapshot_id: { type: 'string' },
} } as const
const file = { file: text, sha256: text, bytes: integer } as const

const rect = { x: number, y: number, width: number, height: number } as const
const layers = { type: 'array', items: { type: 'string' }, required: true } as const
const formats = {
  png: 'png', tiff: 'tif', geotiff: 'geo.tif', pdf: 'pdf', svg: 'svg', geopdf: 'geo.pdf',
} as const satisfies Record<AtlasFormat, string>

// The native atlas worker owns plan and export. Its plugin entry initializes a standalone tool schema.
const atlas = { ...object, properties: {
  coverageLayer: { ...text, description: 'Logical ID of the local vector coverage layer.' },
  filter: { type: 'string', description: 'Literal coverage attribute comparisons.' },
  sortField: { type: 'string', description: 'Coverage field used to order pages. Omit to sort by FID.' },
  descending: { type: 'boolean' },
  pageName: { type: 'string', description: 'An attribute, literal or concatenation for the page name.' },
  crs: text,
  page: { ...object, required: true, properties: { width: number, height: number, dpi: integer } },
  main: { ...object, required: true, properties: { ...rect, layers } },
  index: { ...object, required: true, properties: {
    ...rect, layers, extent: { type: 'array', items: { type: 'number' }, required: true },
  } },
  nameFrame: { ...object, properties: { ...rect, fontSize: number } },
  scale: { required: true, oneOf: [
    { ...object, properties: { mode: { ...text, const: 'margin' }, percent: number } },
    { ...object, properties: { mode: { ...text, const: 'fixed' }, denominator: number } },
  ] },
  formats: { type: 'array', items: { type: 'string', enum: Object.keys(formats) as AtlasFormat[] }, required: true },
} } as const

/**
 * @param spec - The production tool's checked atlas fields.
 * @param index - One-based page index.
 * @returns Atlas filenames in requested format order.
 */
export function atlasFiles(spec: AtlasSpec, index: number) {
  return spec.formats.map(format => `page-${String(index).padStart(3, '0')}.${formats[format]}`)
}

/** Ordered local inputs, renderer specs and print and atlas composition. */
export const pipelineParameters = {
  layers: { type: 'array', required: true, items: { ...labelingLayerSchema, properties: {
    ...labelingLayerSchema.properties,
    styleAsset: { ...assetRef, description: 'Approved registry QML reference for this layer.' },
    obstacleWeight: { type: 'number', description: 'Optional feature obstacle weight from 0 to 2.' },
    snapshot: { ...object, properties: snapshot, description: 'Studio revision, layer ID and data digest for a selection target.' },
  } } },
  styles: { type: 'array', items: layerStyleSchema, description: 'Declarative renderers keyed by the logical layer ID.' },
  tweaks: { type: 'array', items: { ...object, properties: {
    target: { ...text, description: 'Logical layer ID from layers.' },
    selection: { ...object, required: true, properties: {
      ...snapshot, fid: { ...fid, required: true }, fids: { type: 'array', items: fid },
    } },
    mode: { ...text, enum: ['feature', 'layer'], description: 'Restyle selected FIDs or the entire selected vector layer.' },
    color: { ...text, description: 'Replacement #RRGGBB color.' },
    stroke: { type: 'string', description: 'Optional #RRGGBB stroke.' },
    size: { type: 'number', description: 'Optional point diameter or line width in millimetres.' },
  } }, description: 'Up to one style tweak per vector layer.' },
  assetSnapshotDigest: { type: 'string', description: 'Pin the SVG registry generation by its full SHA-256.' },
  layout: layoutSpecSchema,
  layoutTemplate: { ...assetRef, description: 'Approved registry QPT for the print layout. Omit layout when supplying a template.' },
  atlas,
  atlasTemplate: { ...assetRef, description: 'Approved registry QPT with map items named main and index.' },
  visualQa: visualQaOptions,
  output: { ...text, description: 'New runs/name directory. Supply a layout, an atlas, or both.' },
} as const

const page = { pageIndex: integer, featureId: text, pageName: text } as const
/** Ordered coverage page identities checked before export. */
export const planSchema = { ...object, properties: {
  pages: { type: 'array', required: true, items: { ...object, properties: page } },
} } as const
/** Manifest binds the exported products to the applied snapshot and measurements. */
export const manifestSchema = { ...object, properties: {
  schemaVersion: { ...integer, const: 1 },
  assetSnapshotDigest: text,
  layerCount: integer,
  boundAssets: { type: 'array', items: { ...object, properties: {
    target: text, format: { ...text, enum: ['qml', 'qpt'] }, asset_id: text, snapshot_digest: text, sha256: text, version: text,
  } } },
  selectedFeatureCount: integer,
  styledLayerCount: integer,
  labeledLayerCount: integer,
  placedLabelCount: integer,
  frameCount: integer,
  visualQa: visualQaSchema,
  selections: { type: 'array', required: true, items: { ...object, properties: {
    ...snapshot, target: text, mode: { ...text, enum: ['feature', 'layer'] },
    fid: text, fids: { type: 'array', items: { type: 'string' }, required: true },
  } } },
  pages: { type: 'array', required: true, items: { ...object, properties: {
    ...page, files: { type: 'array', required: true, items: { ...object, properties: { ...file, format: text } } },
  } } },
  files: { type: 'array', required: true, items: { ...object, properties: file } },
} } as const
/** Checked production bundle and deterministic receipt fields. */
export const pipelineOutput = { ...object, properties: {
  ...cartographyReceiptFields, manifest: { ...manifestSchema, required: true },
} } as const
/** Atlas pages observed in the native planner. */
export type PlannedPages = InferValue<typeof planSchema>['pages']
