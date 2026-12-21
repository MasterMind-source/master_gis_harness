/** Closed parameters for one explicitly selected spatial relation operation. */
const field = { type:'string',description:'Exact field identifier starting with a letter, including Chinese. Maximum 63 UTF-8 bytes. No expressions.' } as const
const source = { type:'object',required:true,additionalProperties:false,properties:{
  input:{ type:'string',required:true,description:'Session-relative closed .gpkg file without URLs, traversal or symlinks. Both inputs must declare identical CRS WKT, including for metre-based projections.' },
  layer:{ type:'string',required:true,description:'Exact ASCII layer name starting with a letter, then up to 62 letters, digits or underscores.' },
} } as const
/** Mode-specific arguments are checked before any GIS processing. */
export const parameters = {
  a:source,b:source,mode:{ type:'string',required:true,enum:['relation_join','relation_count','relation_aggregate'] },
  predicate:{ type:'string',required:true,enum:['intersects','within','contains','touches','overlaps','crosses','equals'],description:'Exact predicate(A geometry, B geometry), with boundary semantics and no tolerance.' },
  output:{ type:'string',required:true,description:'New Session-relative .gpkg in an existing directory. For delivery, choose ASCII filenames for the output and the separate ZIP archive.' },
  join_type:{ type:'string',enum:['left','inner'],description:'Required only for relation_join.' },
  b_fields:{ type:'array',items:field,description:'Required only for relation_join; [] selects no B attributes.' },
  b_prefix:{ type:'string',description:'Required only for relation_join. Use an ASCII letter then up to 30 letters, digits or underscores. Each prefixed field must fit in 63 UTF-8 bytes.' },
  group_by:{ type:'array',items:field,description:'Only aggregate: omitted means per A with geometry; nonempty list means one geometry-free row per A key, including NULL keys.' },
  aggregates:{ type:'array',description:'Required nonempty only for aggregate. Each matching pair contributes, including repeated B across A.',items:{ type:'object',additionalProperties:false,properties:{
    b_field:{ ...field,required:true },reducer:{ type:'string',required:true,enum:['sum','mean','min','max'] },output_field:{ type:'string',required:true,description:'New letter-led identifier, including Chinese. Both the name and <name>_valid_value_count must fit in 63 UTF-8 bytes.' },
  } } },
  limits:{ type:'object',additionalProperties:false,description:'Only tighten Config. Up to 128 MiB per file, 100000 features per input, 100000 rows and 1000000 pairs or candidates per pass.',properties:{
    max_input_features:{ type:'integer' },max_pairs:{ type:'integer' },max_candidates:{ type:'integer' },max_output_rows:{ type:'integer' },max_bytes:{ type:'integer' },deadline_ms:{ type:'integer' },
  } },
} as const
const metrics = { type:'object',required:true,additionalProperties:false,properties:{
  a:{ type:'integer',required:true },b:{ type:'integer',required:true },pairs:{ type:'integer',required:true },
  unmatched_a:{ oneOf:[{ type:'integer' },{ type:'null' }],required:true },output_rows:{ type:'integer',required:true },candidate_work:{ type:'integer',required:true },
  qc_candidate_work:{ type:'integer',required:true },
  empty_or_null:{ type:'object',required:true,additionalProperties:false,properties:{ a:{ type:'integer',required:true },b:{ type:'integer',required:true } } },
} } as const
const qc = { type:'object',required:true,additionalProperties:false,properties:{
  readbackPassed:{ type:'boolean',const:true,required:true },fieldSchemaMatches:{ type:'boolean',const:true,required:true },featureCountMatches:{ type:'boolean',const:true,required:true },geometryPreserved:{ type:'boolean',const:true,required:true },
  pairOracle:{ type:'string',required:true },rows:{ type:'integer',required:true },
} } as const
const engine = { type:'object',required:true,additionalProperties:false,properties:{
  name:{ type:'string',const:'QGIS',required:true },qgis:{ type:'string',required:true },gdal:{ type:'string',required:true },geos:{ type:'string',required:true },ogrGeos:{ type:'string',required:true },proj:{ type:'string',required:true },
  index:{ type:'string',const:'QgsSpatialIndex',required:true },exact:{ type:'string',const:'QgsGeometry directed predicates',required:true },helperSha256:{ type:'string',required:true },networkEnabled:{ type:'boolean',const:false,required:true },
} } as const
/** Required backend facts validated before publication, including both independent QC passes. */
export const backendSchema = { type:'object',additionalProperties:false,properties:{
  success:{ type:'boolean',const:true,required:true },status:{ type:'string',const:'SUCCEEDED',required:true },
  tool:{ type:'string',const:'spatial.relate',required:true },plugin:{ type:'string',const:'gis-vector-spatial-join',required:true },variant:{ type:'string',const:'qgis',required:true },
  mode:{ type:'string',enum:['relation_join','relation_count','relation_aggregate'],required:true },predicate:{ type:'string',enum:['intersects','within','contains','touches','overlaps','crosses','equals'],required:true },
  output:{ type:'object',required:true,additionalProperties:false,properties:{ layer:{ type:'string',const:'relations',required:true },featureCount:{ type:'integer',required:true },geometry:{ type:'string',required:true } } },
  metrics,qc,engine,
  crs:{ type:'object',required:true,additionalProperties:false,properties:{ wkt:{ type:'string',required:true },axisMapping:{ type:'array',required:true,items:{ type:'integer' } },units:{ type:'string',required:true },dimensions:{ type:'string',const:'XY',required:true } } },
  field_mapping:{ type:'array',required:true,items:{ type:'string' } },
  schema:{ type:'array',required:true,items:{ type:'object',additionalProperties:false,properties:{ name:{ type:'string',required:true },type:{ type:'string',required:true },subtype:{ type:'integer',required:true } } } },
  budgets:{ type:'object',required:true,additionalProperties:false,properties:{ max_input_features:{ type:'integer',required:true },max_pairs:{ type:'integer',required:true },max_candidates:{ type:'integer',required:true },max_output_rows:{ type:'integer',required:true },max_bytes:{ type:'integer',required:true },deadline_ms:{ type:'integer',required:true } } },
  limitations:{ type:'array',required:true,items:{ type:'string' } },
} } as const
/** Complete canonical receipt; the Host supplies source identities and execution metadata. */
export const outputSchema = { type:'object',additionalProperties:false,properties:{
  ...backendSchema.properties,
  pluginVersion:{ type:'string',const:'1.0.0',required:true },toolVersion:{ type:'string',const:'1.0.0',required:true },schemaVersion:{ type:'integer',const:1,required:true },
  output:{ type:'object',required:true,additionalProperties:false,properties:{ ...backendSchema.properties.output.properties,path:{ type:'string',required:true },sha256:{ type:'string',required:true } } },
  inputs:{ type:'array',required:true,items:{ type:'object',additionalProperties:false,properties:{ path:{ type:'string',required:true },layer:{ type:'string',required:true },sha256:{ type:'string',required:true },snapshotSha256:{ type:'string' } } } },
  parameters:{ type:'object',required:true,additionalProperties:false,properties:parameters },cleanupWarnings:{ type:'array',required:true,items:{ type:'string' } },
  callId:{ type:'string',required:true },sessionId:{ type:'string',required:true },
  execution:{ type:'object',required:true,additionalProperties:false,properties:{ started:{ type:'string',required:true },completed:{ type:'string',required:true },taskId:{ oneOf:[{ type:'string' },{ type:'null' }],required:true },runId:{ oneOf:[{ type:'string' },{ type:'null' }],required:true },state:{ type:'string',const:'completed',required:true },exitCode:{ type:'integer',const:0,required:true } } },
} } as const
