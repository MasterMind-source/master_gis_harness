/** Filename formats shared by scientific decoding and research delivery. */
const formats = [
  { suffix: /\.(?:nc|nc4|cdf)$/iu, format: 'netcdf', mediaType: 'application/x-netcdf' },
  { suffix: /\.(?:h5|hdf5|he5)$/iu, format: 'hdf5', mediaType: 'application/x-hdf5' },
  { suffix: /\.zarr\.zip$/iu, format: 'zarr', mediaType: 'application/zip' },
  { suffix: /\.zarr$/iu, format: 'zarr', mediaType: 'application/vnd.zarr' },
  { suffix: /\.cog(?:\.tiff?)?$/iu, format: 'cog', mediaType: 'image/tiff' },
  { suffix: /\.geoparquet$/iu, format: 'geoparquet', mediaType: 'application/vnd.apache.parquet' },
] as const

/** Local decoder format tags. A ZIP Zarr store always requires an approved codec. */
export const nativeScientificFormats = ['netcdf', 'hdf5', 'zarr', 'cog', 'geoparquet'] as const
const native = new Set<string>(nativeScientificFormats)
const codecFields = ['codec_extension_id', 'extension_id', 'capability_tag', 'snapshot_id',
  'expected_manifest_sha256', 'params', 'codec_params']

/** Match the filename suffixes recognized by the scientific decoder.
 * @param path - Dataset path or filename.
 * @returns Decoder format and external reference media type, if recognized.
 */
export function scientificDataFormat(path: string): { readonly format: string; readonly mediaType: string } | undefined {
  const match = formats.find(({ suffix }) => suffix.test(path))
  return match && { format: match.format, mediaType: match.mediaType }
}

/** Detect codec arguments that rule out automatic local decoding.
 * @param params - Authored or bound decode arguments.
 * @returns True if any codec field has a defined value.
 */
export function hasScientificCodecFields(params: Readonly<Record<string, unknown>>): boolean {
  return codecFields.some(field => params[field] !== undefined)
}

/** Check local decoder support, excluding ZIP Zarr stores.
 * @param format - Canonical format hint.
 * @param path - Workspace-relative input when known.
 * @returns Whether the local decoder supports this format and path.
 */
export function isNativeScientificFormat(format: string | undefined, path: string): boolean {
  return format !== undefined && native.has(format) && !/\.zarr\.zip$/iu.test(path)
}

/** Infer a decoder hint from the filename, including plain Parquet suffixes.
 * @param path - Workspace-relative input.
 * @returns The inferred format or undefined for an unrecognized suffix.
 */
export function scientificDecodeHint(path: string): string | undefined {
  return scientificDataFormat(path)?.format ?? (/\.parquet$/iu.test(path) ? 'geoparquet' : undefined)
}

/** Resolve the built-in decoder, giving an explicit format priority over the filename.
 * @param params - Authored or bound decode arguments.
 * @returns The local format or undefined for codec arguments or unsupported inputs.
 */
export function builtinScientificDecodeFormat(params: Readonly<Record<string, unknown>>): string | undefined {
  if (hasScientificCodecFields(params)) return
  const path = typeof params.input_path === 'string' ? params.input_path : ''
  const format = params.format === undefined ? scientificDecodeHint(path) : params.format
  if (typeof format === 'string' && isNativeScientificFormat(format, path)) return format
}
