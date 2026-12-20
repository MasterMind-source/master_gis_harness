/** Resolve the shared decoded-artifact wire fields before raster staging. */
import type { InferValue } from '@deepseek-ai/dsh-tools'

const text = { type: 'string', required: true } as const
const json = { type: 'object', additionalProperties: true } as const
const file = { type: 'object', additionalProperties: true, properties: { path: text, sha256: text } } as const
const files = { type: 'array', required: true, items: file } as const
const kind = { artifact_kind: text } as const
const flat = { ...kind, format: { type: 'string' }, source_metadata: json, metadata: json } as const

/** Legacy raster path, compact reference, or the complete gis_format_decode result. */
export const rasterSource = {
  required: true,
  description: 'Workspace-relative raster path or gis_format_decode GeoTIFF reference with SHA-256.',
  oneOf: [
    { type: 'string' },
    { type: 'object', additionalProperties: false, properties: { ...flat, ...file.properties, size_bytes: { type: 'integer' } } },
    { type: 'object', additionalProperties: false, properties: { ...flat, files } },
    { type: 'object', additionalProperties: true, properties: {
      value: { ...json, required: true, properties: kind }, files,
      format: { type: 'string' },
    } },
  ],
} as const

/** Source evidence carried by a receipt after verifying the file digest. */
export const decodedSourcesSpec = { type: 'array', items: {
  ...file, additionalProperties: false,
  properties: { ...file.properties, ...flat, artifact_kind: { ...text, const: 'geotiff' } },
} } as const

/** Accepted raster path or decoded GeoTIFF reference. */
export type RasterSource = InferValue<typeof rasterSource>
/** Verified decoded references in argument order. */
export type DecodedSources = InferValue<typeof decodedSourcesSpec>

/** @param source - Raster argument. @param evidence - Collects decoded references in argument order.
 * @returns Workspace path for the existing worker.
 */
export function rasterPath(source: RasterSource, evidence: DecodedSources): string {
  if (typeof source === 'string') return source
  const metadata = 'value' in source ? source.value : source.metadata
  const artifactKind = 'value' in source ? source.value.artifact_kind : source.artifact_kind
  if (artifactKind !== 'geotiff') throw Object.assign(
    new Error('INVALID_ARTIFACT_KIND: A raster input requires artifact_kind "geotiff".'), { code: 'INVALID_ARTIFACT_KIND' },
  )
  const file = 'files' in source ? source.files[0] : source
  if (!file || ('files' in source && source.files.length !== 1) || !/^[a-f0-9]{64}$/u.test(file.sha256)
    || !/\.tiff?$/iu.test(file.path)) throw Object.assign(
    new Error('INVALID_DECODED_ARTIFACT: Supply one .tif/.tiff path and its SHA-256.'), { code: 'INVALID_DECODED_ARTIFACT' },
  )
  const { format } = source
  const sourceMetadata = 'value' in source ? undefined : source.source_metadata
  evidence.push({
    path: file.path, sha256: file.sha256, artifact_kind: artifactKind,
    ...(format !== undefined && { format }), ...(metadata && { metadata }),
    ...(sourceMetadata && { source_metadata: sourceMetadata }),
  })
  return file.path
}

/** @param approved - Approved file identity. @param evidence - Decoded references to that file.
 * @throws If a reference disagrees with the digest checked during staging.
 */
export function bindDecodedSource(approved: { path: string; sha256: string }, evidence: DecodedSources): void {
  if (evidence.some(file => file.path === approved.path && file.sha256 !== approved.sha256)) {
    throw Object.assign(new Error('INPUT_CHANGED: The decoded artifact digest differs from the approved digest.'), {
      code: 'INPUT_CHANGED',
    })
  }
}
