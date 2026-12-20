/** Parse model arguments before selecting a decoder or opening a dataset. */
import { z } from 'zod'
import { digestText, extensionId, portablePath } from './codec-snapshot.ts'
import { FormatDecodeError } from './format-decode-error.ts'

const mib = 2 ** 20
/** Default and hard upper limits for decoded bytes and chunk count. */
export const formatDecodeLimits = {
  max_decompressed_bytes: { default: 64 * mib, max: 512 * mib },
  max_chunks: { default: 4096, max: 65_536 },
} as const
const workspacePath = z.string().max(4096).refine(portablePath)
const text = z.string().min(1).max(256).refine(value =>
  value.isWellFormed() && value.trim() === value && !/\p{Cc}/u.test(value))
const formatTag = z.string().regex(/^[a-z][a-z0-9_.+-]{0,127}$/u)
const dimensions = z.int().positive().max(1_000_000)
const targetGrid = z.strictObject({
  bounds: z.tuple([z.number(), z.number(), z.number(), z.number()]),
  width: dimensions,
  height: dimensions,
}).refine(({ bounds: [west, south, east, north], width, height }) =>
  west < east && south < north && width * height <= formatDecodeLimits.max_decompressed_bytes.max)

const decodeFields = z.strictObject({
  variable: text.optional(),
  time_slice: z.union([z.int().nonnegative(), z.iso.datetime(), z.literal('none')]).optional(),
  level: z.union([z.number(), z.literal('none')]).optional(),
  crs: z.string().regex(/^[A-Z][A-Z0-9_-]{0,31}:[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u).optional(),
  qa_mask: z.strictObject({
    variable: text,
    accepted_values: z.array(z.int()).min(1).max(256).refine(values => new Set(values).size === values.length),
  }).optional(),
  target_grid: z.union([targetGrid, z.literal('native')]).optional(),
  max_decompressed_bytes: z.int().positive().max(formatDecodeLimits.max_decompressed_bytes.max).optional(),
  max_chunks: z.int().positive().max(formatDecodeLimits.max_chunks.max).optional(),
})
const jsonObject = z.record(z.string(), z.json())
const request = decodeFields.extend({
  input_path: workspacePath,
  output_dir: workspacePath.optional(),
  output_path: workspacePath.optional(),
  format: formatTag.optional(),
  codec_extension_id: extensionId.optional(),
  extension_id: extensionId.optional(),
  capability_tag: text.optional(),
  snapshot_id: digestText.optional(),
  expected_manifest_sha256: digestText.optional(),
  params: jsonObject.optional(),
  codec_params: jsonObject.optional(),
})

/** Explicit source, selectors, resource limits and optional codec selection or publication. */
export type FormatDecodeRequest = z.infer<typeof request>

const multidimensional = new Set(['netcdf', 'hdf5', 'zarr'])
const suffixes: ReadonlyArray<readonly [RegExp, string]> = [
  [/\.(?:nc|nc4|cdf)$/iu, 'netcdf'], [/\.(?:h5|hdf5|he5)$/iu, 'hdf5'],
  [/\.zarr(?:\.zip)?$/iu, 'zarr'], [/\.cog(?:\.tiff?)?$/iu, 'cog'], [/\.geoparquet$/iu, 'geoparquet'],
]
const axes = ['variable', 'time_slice', 'level', 'crs', 'target_grid'] as const

/** @param input - Untrusted decode arguments. @returns Validated arguments and resolved safety limits. */
export function resolveDecodeRequest(input: unknown) {
  const parsed = request.safeParse(input)
  if (!parsed.success) {
    const invalid = parsed.error.issues.flatMap(issue => issue.code === 'unrecognized_keys'
      ? ['unknown fields'] : [String(issue.path[0] ?? 'request')])
    throw new FormatDecodeError('INVALID_FORMAT_REQUEST', parsed.error, [...new Set(invalid)])
  }
  const {
    input_path, output_dir, output_path, codec_extension_id, extension_id, params, codec_params,
    capability_tag, snapshot_id, expected_manifest_sha256, format, ...selectors
  } = parsed.data
  for (const [first, second, fields] of [
    [output_dir, output_path, ['output_dir', 'output_path']],
    [codec_extension_id, extension_id, ['codec_extension_id', 'extension_id']],
    [params, codec_params, ['params', 'codec_params']],
  ] as const) {
    if (first !== undefined && second !== undefined) throw new FormatDecodeError('INVALID_FORMAT_REQUEST', undefined, fields)
  }
  const detected = suffixes.find(([suffix]) => suffix.test(input_path))?.[1]
  const hintedFormat = format ?? detected
  const id = codec_extension_id ?? extension_id
  if (!hintedFormat && !capability_tag && !id && !snapshot_id) {
    throw new FormatDecodeError('AMBIGUOUS_FORMAT_REQUEST', undefined, ['format'])
  }
  checkDecodeSelectors(hintedFormat, selectors, detected)
  for (const path of [output_dir, output_path]) {
    if (path !== undefined && (path === input_path || input_path.startsWith(path + '/') || path.startsWith(input_path + '/'))) {
      throw new FormatDecodeError('PATH_DENIED')
    }
  }
  return {
    input_path, output_dir, output_path, format: hintedFormat, capability_tag, snapshot_id, expected_manifest_sha256,
    extension_id: id, params: params ?? codec_params,
    selectors: {
      ...selectors, max_decompressed_bytes: selectors.max_decompressed_bytes ?? formatDecodeLimits.max_decompressed_bytes.default,
      max_chunks: selectors.max_chunks ?? formatDecodeLimits.max_chunks.default,
    },
  }
}

/** @param format - Requested or signed format. @param selectors - Validated selectors. @param detected - Recognized source suffix.
 * @returns Normally when all required multidimensional selectors are present.
 */
export function checkDecodeSelectors(format: string | undefined, selectors: z.infer<typeof decodeFields>, detected?: string): void {
  if ((format && multidimensional.has(format)) || (detected && multidimensional.has(detected))) {
    const missing = axes.filter(field => selectors[field] === undefined)
    if (missing.length) throw new FormatDecodeError('AMBIGUOUS_FORMAT_REQUEST', undefined, missing)
  }
}

/** Normalize paths, aliases and budgets before dispatch. */
export type ResolvedFormatDecodeRequest = ReturnType<typeof resolveDecodeRequest>
