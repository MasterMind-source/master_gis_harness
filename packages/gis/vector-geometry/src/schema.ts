/** Closed model-facing inputs and structured result shared by the three native tools. */
const path = { type: 'string', required: true, description: 'Session-relative new .gpkg output or existing read-only input; no traversal, URI, symlink or hardlinked source. Parent must exist.' } as const
const layer = { type: 'string', required: true, description: 'Exact source layer, ASCII letter followed by at most 62 ASCII letters, digits or underscores. Output retains this name.' } as const
const common = { input: path, layer, output: path } as const
const bufferPath = { type: 'string', required: true } as const
/** Planar area and polygon perimeter or line length in projected metres. */
export const measureParameters = { ...common,
  measures: { type:'array',required:true,items:{ type:'string',enum:['area','length'] },description:'Nonempty unique measures; area only for polygon families; length is perimeter including holes for polygons.' },
  measurementMode: { type:'string',enum:['planar_projected'],required:true },
  unit: { type:'string',enum:['metre'],required:true },
  includePerFeature: { type:'boolean',required:true,description:'Include per-feature measurement rows in receipt. Output fields are always written.' },
} as const
/** Per-feature Douglas–Peucker simplification; no cross-feature topology promise. */
export const simplifyParameters = { ...common,
  tolerance: { type:'number',required:true,description:'Finite positive tolerance in projected metres. Nonempty valid type-preserving output and bidirectional boundary containment are required.' },
  unit: { type:'string',enum:['metre'],required:true },
  preserveTopology: { type:'boolean',required:true,description:'Use native topology-preserving simplification per feature. Both modes reject invalid or collapsed output.' },
} as const
/** Linework MakeValid; explicit single-to-multi policy, with collection/collapse refusal. */
export const repairParameters = { ...common,
  method: { type:'string',enum:['make_valid'],required:true },
  onTypeChange: { type:'string',enum:['preserve_multi','reject'],required:true,description:'preserve_multi permits only single-to-corresponding-multi promotion; the entire layer is normalized to multi. Collections and lower dimensions always fail.' },
} as const
/** Polygon buffers in the input's projected metre CRS. */
export const bufferParameters = {
  input: { ...bufferPath, description: 'Read-only Session-relative .gpkg.' },
  layer: { ...bufferPath, description: 'Exact layer name beginning with an ASCII letter.' },
  output: { ...bufferPath, description: 'New Session-relative .gpkg in an existing directory.' },
  distance_m: { type: 'number', required: true, description: 'Finite positive buffer radius in metres.' },
  segments: { type: 'integer', description: 'Segments per quadrant, 1 to 64. Defaults to 16.' },
  quad_segs: { type: 'integer', description: 'Alias for segments. Supply at most one.' },
  dissolve: { type: 'boolean', description: 'Union all buffers into one feature without source attributes.' },
} as const
/** Host validates required receipt sections while backend QC checks every record. */
export const outputSchema = { type:'object',additionalProperties:false,properties:{
  success:{ type:'boolean',const:true,required:true },tool:{ type:'string',required:true },
  plugin:{ type:'string',required:true },variant:{ type:'string',required:true },schemaVersion:{ type:'integer',required:true },pluginVersion:{ type:'string',required:true },toolVersion:{ type:'string',required:true },
  callId:{ type:'string',required:true },sessionId:{ type:'string',required:true },
  input:{ type:'object',additionalProperties:true,required:true },output:{ type:'object',additionalProperties:true,required:true },
  parameters:{ type:'object',additionalProperties:true,required:true },engine:{ type:'object',additionalProperties:true,required:true },
  report:{ type:'object',additionalProperties:true,required:true },qc:{ type:'object',additionalProperties:true,required:true },
  execution:{ type:'object',additionalProperties:true,required:true },cleanupWarnings:{ type:'array',items:{ type:'string' },required:true },
} } as const
