/** Filename formats shared by scientific decoding and research delivery. */
const formats = [
  { suffix: /\.(?:nc|nc4|cdf)$/iu, format: 'netcdf', mediaType: 'application/x-netcdf' },
  { suffix: /\.(?:h5|hdf5|he5)$/iu, format: 'hdf5', mediaType: 'application/x-hdf5' },
  { suffix: /\.zarr\.zip$/iu, format: 'zarr', mediaType: 'application/zip' },
  { suffix: /\.zarr$/iu, format: 'zarr', mediaType: 'application/vnd.zarr' },
  { suffix: /\.cog(?:\.tiff?)?$/iu, format: 'cog', mediaType: 'image/tiff' },
  { suffix: /\.geoparquet$/iu, format: 'geoparquet', mediaType: 'application/vnd.apache.parquet' },
] as const

/** Match the filename suffixes recognized by the scientific decoder.
 * @param path - Dataset path or filename.
 * @returns Decoder format and external reference media type, if recognized.
 */
export function scientificDataFormat(path: string): { readonly format: string; readonly mediaType: string } | undefined {
  const match = formats.find(({ suffix }) => suffix.test(path))
  return match && { format: match.format, mediaType: match.mediaType }
}
