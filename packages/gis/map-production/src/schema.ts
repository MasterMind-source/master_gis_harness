/** Parameters and validated receipt for the fixed and Unicode thematic layouts. @module */
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import type { InferArgs, InferValue } from '@deepseek-ai/dsh-tools'
import type { Config } from './index.ts'

const text = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const
const arrayInteger = { type: 'integer' } as const
const yes = { type: 'boolean', const: true, required: true } as const
const item = { type: 'object', additionalProperties: false, required: true } as const
const file = { path: text, sha256: text, sizeBytes: integer } as const
export const productionTool = 'map.produce'
export const productionParameters = {
  layoutVersion: { type: 'integer', enum: [1, 2], description: 'Match the style version. Omit for fixed v1. For v2 supply widthMm, heightMm and dpi.' },
  rasterMode: { type: 'string', enum: ['codes', 'values'], description: 'v2 prefers preclassified integer codes (default). Use values for [a,b) intervals with final ≥ last threshold.' },
  qaRaster: { type: 'string', description: 'v2 optional aligned .tif mask. 1 paints gray above classes or NoData, 0 and masked pixels leave the base unchanged.' },
  subtitle: { type: 'string', description: 'Optional v2 Unicode subtitle.' },
  unit: { type: 'string', description: 'Optional v2 legend unit.' },
  widthMm: { type: 'integer', description: 'v2 paper width, 180–420 mm.' },
  heightMm: { type: 'integer', description: 'v2 paper height, 140–420 mm.' },
  dpi: { type: 'integer', description: 'v2 resolution, 96–300 dpi. Maximum 4800 pixels per side and 16 million pixels total.' },
  raster: { ...text, description: 'Workspace-relative single-band GeoTIFF in a local projected EPSG CRS in metres, excluding EPSG:3857.' },
  overlay: { type: 'string', description: 'Optional v1 workspace-relative GeoPackage overlay in the raster CRS.' },
  overlayLayer: { type: 'string', description: 'Required with overlay. Use a printable ASCII layer name without |.' },
  style: { ...text, description: 'Workspace-relative schemaVersion 1 or 2 visual class JSON. Use locale zh-CN in a v1 style for Chinese legend headings and footer.' },
  title: { ...text, description: 'Printable single-line title up to 80 characters. Both layouts support UTF-8 Chinese with a suitable font. Use plain text without expressions.' },
  output: { ...text, description: 'New .png file. v1 requires an ASCII filename at workspace root. v2 accepts existing workspace subdirectories and Unicode. Use an ASCII filename for the delivery ZIP.' },
} as const
export const productionOutput = { type: 'object', additionalProperties: false, properties: {
  success: yes,
  tool: { ...text, const: productionTool },
  sessionId: text,
  callId: text,
  backend: { ...item, properties: { name: { ...text, const: 'PyQGIS' }, version: text } },
  inputs: { type: 'array', items: { type: 'object', additionalProperties: false, properties: file }, required: true },
  output: { ...item, properties: { ...file, mediaType: { ...text, const: 'image/png' } } },
  qc: { ...item, properties: {
    status: { ...text, const: 'PASSED' }, readbackPassed: yes, sourceMatch: yes,
    rasterDimensions: { type: 'array', items: arrayInteger, required: true },
  } },
  map: { ...item, properties: {
    crs: text, width: integer, height: integer,
    thematic: { type: 'object', additionalProperties: false, properties: {
      layoutVersion: { ...integer, const: 2 }, dpi: integer, widthMm: integer, heightMm: integer,
      rasterMode: text, subtitle: text, unit: text, qaPixels: integer, classCounts: { type: 'array', items: arrayInteger, required: true },
      font: { ...item, properties: { family: text, path: text, index: integer, glyphsChecked: integer } },
      boxes: { type: 'array', required: true, items: { type: 'object', additionalProperties: false,
        properties: { name: text, x: integer, y: integer, width: integer, height: integer } } },
    } },
    title: text, legendTitle: text, legend: { type: 'array', items: { type: 'object', additionalProperties: false,
      properties: { label: text, color: text } }, required: true },
    overlay: { type: 'boolean', required: true },
    scale: { ...item, properties: { unit: { ...text, enum: ['m', 'km'] }, unitsPerSegment: { type: 'number', required: true }, segments: { ...integer, const: 2 } } },
  } },
  execution: { ...item, properties: { state: { ...text, const: 'completed' } } },
} } as const
export type Request = InferArgs<typeof productionParameters>
export type Receipt = InferValue<typeof productionOutput>
export interface CallIdentity { sessionId: string; callId: string }

const outputSchema = valueSchemaSpecToJsonSchema(productionOutput)

export function failure(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code })
}

export function parseReceipt(value: unknown, request: Request, identity: CallIdentity, config: Config): Receipt {
  const fail = (): never => { throw failure('CONTRACT', 'Invalid map-production receipt; inspect the destination before retrying') }
  if (validateJsonSchemaValue(outputSchema, value, '').length) fail()
  const receipt = value as Receipt
  const fileMatches = (entry: Receipt['inputs'][number] | undefined, path: string, limit: number) =>
    entry && entry.path === path && /^[a-f0-9]{64}$/.test(entry.sha256)
      && Number.isSafeInteger(entry.sizeBytes) && entry.sizeBytes > 0 && entry.sizeBytes <= limit
  const { width, height, thematic } = receipt.map
  const extra = request.qaRaster ?? request.overlay
  const [cols, rows] = receipt.qc.rasterDimensions
  if (!cols || !rows || cols < 2 || rows < 2 || receipt.qc.rasterDimensions.length !== 2) return fail()
  const cells = cols * rows
  if (request.layoutVersion === 2) {
    const pixels = (mm?: number) => Math.round((mm ?? 0) * (request.dpi ?? 0) / 25.4)
    if (!thematic || cells > 8_000_000 || width !== pixels(request.widthMm) || height !== pixels(request.heightMm)
      || width <= 0 || height <= 0 || width > 4800 || height > 4800 || width * height > 16_000_000
      || thematic.dpi !== request.dpi || thematic.widthMm !== request.widthMm || thematic.heightMm !== request.heightMm
      || thematic.rasterMode !== (request.rasterMode ?? 'codes') || thematic.subtitle !== (request.subtitle ?? '')
      || thematic.unit !== (request.unit ?? '') || !thematic.font.family || !thematic.font.path.startsWith('/')
      || thematic.font.glyphsChecked <= 0 || thematic.classCounts.length < 2 || thematic.classCounts.length > 8
      || thematic.classCounts.some(count => count < 0) || thematic.classCounts.reduce((n, count) => n + count, 0) > cells
      || thematic.qaPixels < 0 || thematic.qaPixels > (request.qaRaster ? cells : 0)
      || receipt.map.legend.length !== thematic.classCounts.length + (request.qaRaster ? 2 : 1)) return fail()
    const expected = new Set(['title', 'subtitle', 'map', 'legend', 'north', 'scale', 'crs'])
    for (const [index, box] of thematic.boxes.entries()) {
      if (!expected.delete(box.name) || box.x < 0 || box.y < 0 || box.width <= 0 || box.height <= 0
        || box.x + box.width > width || box.y + box.height > height
        || thematic.boxes.slice(0, index).some(other => other.x < box.x + box.width && box.x < other.x + other.width
          && other.y < box.y + box.height && box.y < other.y + other.height)) fail()
    }
    if (expected.size) fail()
  } else if (thematic || cells > 4_000_000 || width !== 1260 || height !== 840 || receipt.map.legend.length > 6) fail()
  if (receipt.sessionId !== identity.sessionId || receipt.callId !== identity.callId
    || receipt.backend.version !== config.qgisVersion || !fileMatches(receipt.output, request.output, config.maxOutputBytes)
    || receipt.inputs.length !== (extra === undefined ? 2 : 3)
    || !fileMatches(receipt.inputs[0], request.raster, config.maxFileBytes)
    || !fileMatches(receipt.inputs[1], request.style, config.maxFileBytes)
    || (extra !== undefined && !fileMatches(receipt.inputs[2], extra, config.maxFileBytes))
    || new Set(receipt.inputs.map(input => input.path)).size !== receipt.inputs.length
    || receipt.map.title !== request.title || !/^EPSG:[1-9][0-9]*$/.test(receipt.map.crs)
    || receipt.map.overlay !== (extra !== undefined)
    || receipt.map.legend.length < 2
    || !receipt.map.legend.every(row => row.label && /^#[a-f0-9]{6}$/.test(row.color))
    || !Number.isFinite(receipt.map.scale.unitsPerSegment) || receipt.map.scale.unitsPerSegment <= 0) fail()
  return receipt
}
