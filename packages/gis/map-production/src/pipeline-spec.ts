/** Model fields and artifact records for the unified cartography export. */
import type { AtlasFormat, AtlasSpec } from '@deepseek-ai/dsh-gis-map-atlas'
import { atlasFormatExtensions as formats } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { labelingLayerSchema } from '@deepseek-ai/dsh-gis-map-labeling'
import { layoutSpecSchema } from '@deepseek-ai/dsh-gis-map-layout'
import { cartographyReceiptFields, layerStyleSchema } from '@deepseek-ai/dsh-gis-map-styling'
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema, type InferValue, type ParameterPropertySpec } from '@deepseek-ai/dsh-tools'
import type { SemanticQaOutcome, SemanticQaPolicy } from './semantic-qa.ts'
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
const [single, categorized, graduated, manual, ...otherStyles] = layerStyleSchema.oneOf
const { values, ...graduatedFields } = graduated.properties
const sourceValues = 'Omit values to read the numeric field from the frozen vector layer. NULL attributes get a separate legend entry.'
const productionStyle = { oneOf: [
  single, categorized, graduated,
  { ...graduated, properties: {
    ...graduatedFields, method: { ...text, enum: ['quantile', 'equal'] },
    field: { ...graduatedFields.field, description: sourceValues },
  } },
  { ...manual, properties: {
    ...manual.properties, values: { ...manual.properties.values, description: values.description + ' ' + sourceValues },
  } },
  ...otherStyles,
] } as const

const layout = { ...layoutSpecSchema, properties: {
  ...layoutSpecSchema.properties,
  frames: { ...layoutSpecSchema.properties.frames, items: {
    ...layoutSpecSchema.properties.frames.items, properties: {
      ...layoutSpecSchema.properties.frames.items.properties,
      crs: { ...text, description: 'Frame EPSG code. Use EPSG:8857 for an Equal Earth world map with a metric scale bar.' },
      extent: { ...layoutSpecSchema.properties.frames.items.properties.extent,
        description: '[xmin, ymin, xmax, ymax] in frame units. For EPSG:8857, an example world extent in metres is [-17500000, -8600000, 17500000, 8600000].' },
    },
  } },
  legend: { ...layoutSpecSchema.properties.legend,
    description: 'Reserve a box clear of other layout items. Allow space for every thematic class, the NULL entry and their labels.' },
} } as const

const semanticQaPolicy = { ...object, properties: {
  allowImageEgress: { type: 'boolean', const: true, required: true },
  provider: text,
  model: text,
  timeoutMs: integer,
  maxDimension: integer,
  maxPixels: integer,
  maxPngBytes: integer,
  maxOutputTokens: integer,
  maxCostNanoUsd: integer,
} satisfies Record<keyof SemanticQaPolicy, ParameterPropertySpec> } as const
const semanticQaPolicyCheck = valueSchemaSpecToJsonSchema(semanticQaPolicy)

/**
 * @param value - Trusted Host settings for a single map task. Task arguments cannot grant image egress.
 * @returns An explicitly enabled policy with finite limits, or undefined when image critique is unavailable.
 */
export function resolveSemanticQaPolicy(value: unknown): SemanticQaPolicy | undefined {
  if (validateJsonSchemaValue(semanticQaPolicyCheck, value, 'semanticQa').length) return
  const policy = value as InferValue<typeof semanticQaPolicy>
  const { provider, model, timeoutMs, maxDimension, maxPixels, maxPngBytes, maxOutputTokens, maxCostNanoUsd } = policy
  if (!provider.trim() || !model.trim() || timeoutMs > 2_147_483_647
    || ![timeoutMs, maxDimension, maxPixels, maxPngBytes, maxOutputTokens, maxCostNanoUsd]
      .every(limit => Number.isSafeInteger(limit) && limit > 0)) return
  return { ...policy }
}

const rect = { x: number, y: number, width: number, height: number } as const
const layers = { type: 'array', items: { type: 'string' }, required: true } as const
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
  styles: { type: 'array', items: productionStyle, description: 'Declarative renderers keyed by the logical layer ID.' },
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
  layout,
  layoutTemplate: { ...assetRef, description: 'Approved registry QPT for the print layout. Omit layout when supplying a template.' },
  atlas,
  atlasTemplate: { ...assetRef, description: 'Approved registry QPT with map items named main and index.' },
  visualQa: visualQaOptions,
  semanticQa: { ...object, properties: { enabled: { type: 'boolean', const: true, required: true } },
    description: 'Request one semantic map critique when the host authorizes image egress.' },
  output: { ...text, description: 'New runs/name directory. Supply a layout, an atlas, or both.' },
} as const

const page = { pageIndex: integer, featureId: text, pageName: text } as const
/** Ordered coverage page identities checked before export. */
export const planSchema = { ...object, properties: {
  pages: { type: 'array', required: true, items: { ...object, properties: page } },
} } as const

const bundleEvidence = { ...object, properties: {
  preview: visualQaSchema.properties.selectedArtifact,
  metrics: visualQaSchema.properties.rounds.items.properties.metrics,
  files: { type: 'array', required: true, items: { ...object, properties: file } },
} } as const
const semanticQaSkipReasons = [
  'egress-denied', 'offline', 'vision-unavailable', 'timeout', 'budget', 'image-limit',
  'invalid-critique', 'invalid-revision', 'atlas-read-only',
] as const satisfies readonly NonNullable<SemanticQaOutcome['semanticQaSkippedReason']>[]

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
  classifications: { type: 'array', items: { ...object, properties: {
    layerId: text, field: text, method: { ...text, enum: ['equal', 'quantile', 'manual'] },
    validCount: integer, nullCount: integer, nodataCount: integer,
    breaks: { type: 'array', required: true, items: { type: 'number' } },
    classCounts: { type: 'array', required: true, items: { type: 'integer' } },
  } }, description: 'Applied breaks and counts for graduated styles read from frozen layer fields.' },
  labeledLayerCount: integer,
  placedLabelCount: integer,
  frameCount: integer,
  visualQa: visualQaSchema,
  baselineEvidence: { ...bundleEvidence, description: 'Readback evidence of the deterministic baseline bundle.' },
  semanticCritiqueSha256: { type: 'string', description: 'Digest of the Session audit text.' },
  requiredFiles: { type: 'array', items: { type: 'string' } },
  atlasFormats: { type: 'array', items: { type: 'string', enum: Object.keys(formats) as AtlasFormat[] } },
  candidateEvidence: { ...bundleEvidence, description: 'Readback evidence of the isolated single-page candidate bundle.' },
  selectedBundle: { type: 'string', enum: ['baseline', 'candidate'] },
  semanticQaSkippedReason: { type: 'string', enum: semanticQaSkipReasons },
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
