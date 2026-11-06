/** Model-facing parameters shared by the four fixed overlay operations. */
const path = { type: 'string', required: true, description: 'Session-relative .gpkg path; no symlinks or traversal. Output must be new with an existing parent.' } as const
const layer = { type: 'string', required: true, description: 'Exact layer name: ASCII letter then up to 62 letters, digits or underscores.' } as const
/** A=input, B=overlay; both explicitly declare the same supported CRS. */
export const parameters = { input: path, layer, overlay: path, overlayLayer: layer, output: path } as const
