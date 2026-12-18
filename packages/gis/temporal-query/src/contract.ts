import type { InferArgs, ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'

export const predicates = ['timestamp_in_window', 'validity_overlaps', 'validity_contains_window'] as const
const nullableText = { oneOf: [{ type:'string' }, { type:'null' }] } as const
const windowFields = {
  start: { type:'string', required:true },
  end: { type:'string', required:true },
} as const

export const parameters = {
  schema_version:{ type:'string',const:'1',required:true },
  dataset_ref:{ type:'string',required:true,description:'Host-registered local dataset ID.' },
  time_field:{ ...nullableText,required:true,description:'Registered timestamp field. Null for validity predicates.' },
  validity_fields:{ required:true,oneOf:[{ type:'null' },{ type:'object',additionalProperties:false,properties:{
    from:{ type:'string',required:true },to:{ type:'string',required:true },
  } }] },
  temporal_predicate:{ type:'string',enum:predicates,required:true },
  window:{ type:'object',additionalProperties:false,properties:windowFields,required:true,
    description:'RFC3339 with Z or a known numeric offset, up to 6 fractional digits. Start is included and end is excluded.' },
  spatial_filter:{ oneOf:[{ type:'null' },{ type:'object',additionalProperties:false,properties:{
    geometry_ref:{ type:'string',required:true },predicate:{ type:'string',enum:['intersects','within','contains'],required:true },
  } }] },
  target_crs:nullableText,
  limit:{ type:'integer',required:true,description:'Page size, from 1 to 1000.' },
  cursor:{ ...nullableText,description:'Use the cursor with the same dataset, fields, time window and predicate.' },
  output_ref:nullableText,
} as const satisfies ParameterSchemaSpec

export type QueryArgs = InferArgs<typeof parameters>

const fieldValue = { oneOf:[{ type:'string' },{ type:'number' },{ type:'null' }] } as const
const str = { type:'string',required:true } as const
const int = { type:'integer',required:true } as const
const bool = { type:'boolean',required:true } as const
const featureSchema = {
  type:'object',additionalProperties:false,properties:{
    id:str,time_utc:str,valid_to_utc:{ ...nullableText,required:true },
    attributes:{ type:'array',required:true,items:{
      type:'object',additionalProperties:false,properties:{ field:str,value:{ ...fieldValue,required:true } },
    } },
  },
} as const

export const resultSchema = {
  type:'object',additionalProperties:false,properties:{
    status:{ type:'string',const:'ok',required:true },query_id:str,
    dataset_identity:{ type:'object',additionalProperties:false,required:true,properties:{ id:str,sha256:str } },
    matched_count:int, returned:int, truncated:bool, next_cursor:{ ...nullableText,required:true },
    features:{ type:'array',items:featureSchema,required:true },
    temporal_semantics:{ type:'object',additionalProperties:false,required:true,properties:{
      predicate:{ type:'string',enum:predicates,required:true },
      window_utc:{ type:'object',additionalProperties:false,properties:windowFields,required:true },
      interval:{ type:'string',const:'[start,end)',required:true },open_end_allowed:bool,
    } },
    spatial_semantics:{ type:'string',const:'none',required:true },
    qc:{ type:'object',additionalProperties:false,required:true,properties:{
      status:{ type:'string',const:'PASS',required:true },scanned_rows:int,stable_sort:str,features_sha256:str,
    } },
    provenance:{ type:'object',additionalProperties:false,required:true,properties:{
      backend:{ type:'string',const:'sqlite',required:true },backend_version:str,tool_version:str,template_version:str,
      input_window:{ type:'object',additionalProperties:false,properties:windowFields,required:true },
    } },
    limitations:{ type:'array',items:{ type:'string' },required:true },
  },
} as const satisfies ValueSchemaSpec

const feature = z.strictObject({
  id:z.string().regex(/^-?[0-9]{1,19}$/u), time_utc:z.string(), valid_to_utc:z.string().nullable(),
  attributes:z.array(z.strictObject({ field:z.string(),value:z.union([z.string(),z.number(),z.null()]) })),
})
export const sortKey = z.tuple([z.string().regex(/^-?[0-9]{1,19}$/u),z.string().regex(/^-?[0-9]{1,19}$/u)])
export const workerResult = z.discriminatedUnion('status',[
  z.strictObject({ status:z.literal('ok'),matched_count:z.number().int().nonnegative(),scanned_rows:z.number().int().nonnegative(),
    backend_version:z.string(),features:z.array(feature),more:z.boolean(),last:sortKey.nullable(),
    window_utc:z.strictObject({ start:z.string(),end:z.string() }) }),
  z.strictObject({ status:z.literal('error'),code:z.enum([
    'INVALID_TIME','INVALID_INTERVAL','TEMPORAL_SEMANTICS_UNKNOWN','FIELD_NOT_ALLOWED',
    'INVALID_SCHEMA','QUERY_LIMIT_EXCEEDED','BACKEND_UNAVAILABLE',
  ]) }),
])
