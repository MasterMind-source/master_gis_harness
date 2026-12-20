/** Decoded artifact references accepted by the statistics tool. */
import type { InferValue } from '@deepseek-ai/dsh-tools'

const text = { type: 'string', required: true } as const
const json = { type: 'object', additionalProperties: true } as const
const file = { type: 'object', additionalProperties: true, properties: { path: text, sha256: text } } as const
const files = { type: 'array', required: true, items: file } as const
const kind = { artifact_kind: text } as const
const flat = { ...kind, format: { type: 'string' }, source_metadata: json, metadata: json } as const

/** Workspace path, compact reference, or complete gis_format_decode result. */
export const decodedInput = {
  required: true,
  description: 'Workspace-relative path or gis_format_decode geoparquet reference with SHA-256.',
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
  properties: { ...file.properties, ...flat, artifact_kind: { ...text, const: 'geoparquet' } },
} } as const

type Source = InferValue<typeof decodedInput>
type Evidence = InferValue<typeof decodedSourcesSpec>[number]

/** @param source - Decoded input declared by the tool caller.
 * @returns The file evidence to check against the staged bytes.
 */
export function decodedReference(source: Exclude<Source, string>): Evidence {
  const metadata = 'value' in source ? source.value : source.metadata
  const artifactKind = 'value' in source ? source.value.artifact_kind : source.artifact_kind
  if (artifactKind !== 'geoparquet') throw Object.assign(
    new Error('INVALID_ARTIFACT_KIND: This input requires artifact_kind "geoparquet".'), { code: 'INVALID_ARTIFACT_KIND' },
  )
  const file = 'files' in source ? source.files[0] : source
  if (!file || ('files' in source && source.files.length !== 1) || !/^[a-f0-9]{64}$/u.test(file.sha256)
    || !/\.(geo)?parquet$/iu.test(file.path)) throw Object.assign(
    new Error('INVALID_DECODED_ARTIFACT: Supply one geoparquet file and its SHA-256.'), { code: 'INVALID_DECODED_ARTIFACT' },
  )
  const { format } = source
  const sourceMetadata = 'value' in source ? undefined : source.source_metadata
  return {
    path: file.path, sha256: file.sha256, artifact_kind: artifactKind,
    ...(format !== undefined && { format }), ...(metadata && { metadata }),
    ...(sourceMetadata && { source_metadata: sourceMetadata }),
  }
}
