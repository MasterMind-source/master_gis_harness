/** Model-facing parameters shared by the four fixed overlay operations. */
const path = { type: 'string', required: true, description: 'Session-relative .gpkg path without symlinks or traversal.' } as const
const layer = { type: 'string', required: true, description: 'Exact layer name: ASCII letter then up to 62 letters, digits or underscores.' } as const
/** A=input, B=overlay; both explicitly declare the same supported CRS. */
export const parameters = {
  input: { ...path, description: path.description + ' Both inputs must declare the same 2D EPSG CRS, projected in metres or geographic in degrees.' },
  layer,
  overlay: { ...path, description: path.description + ' Both layers support Chinese field identifiers starting with a letter. Names including any overlay_ prefix must fit in 63 UTF-8 bytes.' },
  overlayLayer: layer,
  output: { ...path, description: path.description + ' Choose a new file in an existing directory. For delivery, choose ASCII filenames for the output and the separate ZIP archive.' },
} as const
