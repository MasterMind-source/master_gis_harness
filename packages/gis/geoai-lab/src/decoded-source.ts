/** Normalize decoder results for review grants and tabular plans. */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { pinnedPath } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { ToolArgsError, type ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'

const text = { type: 'string', required: true } as const
const object = { type: 'object', additionalProperties: true } as const
const path = z.string().regex(/^assets\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.(?:tiff?|parquet|geoparquet|png|jpg|csv|json|geojson|npy|npz)$/i)
const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const file = z.strictObject({ path, sha256: digest })
const fileFields = { path: text, sha256: text }
const artifact_kind = z.string()
const metadata = z.record(z.string(), z.json())
const compact = {
  artifact_kind, format: z.string().optional(), source_metadata: metadata.optional(), metadata: metadata.optional(),
}
const flat = { artifact_kind: text, format: { type: 'string' }, source_metadata: object, metadata: object } as const
const files = z.array(file.extend({ size_bytes: z.int().optional() }).loose()).length(1)
const filesSpec = { type: 'array', required: true, items: { ...object, properties: fileFields } } as const
const references = [
  { type: 'object', additionalProperties: false, properties: { ...flat, ...fileFields, size_bytes: { type: 'integer' } } },
  { type: 'object', additionalProperties: false, properties: { ...flat, files: filesSpec } },
  { ...object, properties: { value: { ...object, required: true, properties: { artifact_kind: text } }, files: filesSpec,
    format: { type: 'string' } } },
] as const satisfies readonly ValueSchemaSpec[]

/** Tool fields for one decoded input or an existing workspace path. */
export const sourceSpec = { oneOf: [{ type: 'string' }, ...references] } as const
/** Existing reviewed pins remain valid for experiment inputs. */
export const experimentSourceSpec = {
  oneOf: [...sourceSpec.oneOf, { type: 'object', additionalProperties: false, properties: fileFields }],
} as const

/** Valid input reference forms for review and planning. */
export const sourceRequest = z.union([
  path,
  file,
  file.extend({ ...compact, size_bytes: z.int().optional() }),
  z.strictObject({ ...compact, files }),
  z.looseObject({ value: z.object({ artifact_kind }).catchall(z.json()), files, format: z.string().optional() }),
])
type Source = z.infer<typeof sourceRequest>

const extensions = { geotiff: /\.tiff?$/iu, parquet: /\.parquet$/iu, geoparquet: /\.(?:geo)?parquet$/iu }
type Kind = keyof typeof extensions
type Reference = z.infer<typeof file> & {
  artifact_kind?: Kind
  format?: string
  source_metadata?: z.infer<typeof metadata>
  metadata?: z.infer<typeof metadata>
}

/** @param source - Parsed file reference with an optional decoder artifact kind.
 * @param kinds - Decoder kinds supported by this operation.
 * @returns Normalized file evidence to verify before use.
 */
export function normalizeSource(source: Exclude<Source, string>, kinds: readonly Kind[]): Reference {
  if (!('files' in source) && !('artifact_kind' in source)) return { path: source.path, sha256: source.sha256 }
  const decoded = 'value' in source ? source.value : source
  const kind = kinds.find(kind => kind === decoded.artifact_kind)
  if (!kind) throw new ToolArgsError(['INVALID_ARTIFACT_KIND: Use ' + kinds.join(' or ') + '.'])
  const item = 'files' in source ? source.files[0] : source
  if (!item || !extensions[kind].test(item.path)) {
    throw new ToolArgsError(['INVALID_DECODED_ARTIFACT: Use a matching file extension and one asset SHA-256.'])
  }
  const sourceMetadata = 'value' in source ? undefined : source.source_metadata
  const meta = 'value' in source ? source.value : source.metadata
  return { path: item.path, sha256: item.sha256, artifact_kind: kind,
    ...(source.format !== undefined && { format: source.format }),
    ...(sourceMetadata && { source_metadata: sourceMetadata }), ...(meta && { metadata: meta }) }
}

/** @param root - Canonical Session workspace.
 * @param reference - Decoder file expected to match the bytes read.
 * @param signal - Planning cancellation.
 * @returns Resolves when the open, bounded file matches the declared digest.
 */
export async function verifyPlanSource(root: string | undefined, reference: z.infer<typeof file>, signal: AbortSignal) {
  if (!root || !isAbsolute(root) || resolve(root) !== root) throw new ToolArgsError(['Provide a Session workspace for the decoded input.'])
  const filename = join(root, reference.path)
  const flags = process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  let handle
  try {
    if (await realpath(filename) !== filename) throw new Error('Asset contains a symlink')
    handle = await open(filename, flags)
    const before = await handle.stat({ bigint: true })
    if (!before.isFile() || before.size < 1 || before.size > BigInt(512 * 2 ** 20) || await pinnedPath(handle, filename) !== filename) {
      throw new Error('Asset is not a bounded regular file')
    }
    const hash = createHash('sha256')
    let size = 0
    for await (const chunk of handle.createReadStream({ end: Number(before.size) - 1, autoClose: false, signal })) {
      if (!Buffer.isBuffer(chunk)) throw new Error('Expected binary asset data')
      hash.update(chunk)
      size += chunk.length
    }
    const after = await handle.stat({ bigint: true })
    if (size !== Number(before.size) || after.size !== before.size || after.mtimeNs !== before.mtimeNs
      || after.ctimeNs !== before.ctimeNs || hash.digest('hex') !== reference.sha256) throw new Error('Asset changed')
  } catch (error) {
    signal.throwIfAborted()
    const failure = new ToolArgsError(['INVALID_DECODED_ARTIFACT: Provide a stable asset matching the decoder SHA-256.'])
    failure.cause = error
    throw failure
  } finally {
    await handle?.close()
  }
}
