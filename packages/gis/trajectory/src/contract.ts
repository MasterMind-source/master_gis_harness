import type { InferArgs, ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'

export const fieldMapping = {
  row_id:{ type:'string',required:true },object_id:{ type:'string',required:true },observed_at:{ type:'string',required:true },
} as const
const text={ type:'string',required:true } as const
const integer={ type:'integer',required:true } as const
const number={ type:'number',required:true } as const
export const prepareArgs = {
  schema_version:{ ...text,const:'1' },
  input_ref:{ ...text,description:'Host-registered trajectory asset ID.' },
  layer:{ ...text,description:'Registered GeoPackage point layer.' },
  fields:{ type:'object',additionalProperties:false,properties:fieldMapping,required:true },
  duplicate_policy:{ ...text,enum:['reject','collapse_exact'] },
  max_gap_seconds:{ ...number,description:'Split strictly above this positive gap. Maximum seven days, microsecond precision.' },
  outlier_policy:{ type:'object',additionalProperties:false,required:true,properties:{ mode:{ ...text,const:'flag_only' } } },
  output_dir:{ ...text,description:'New directory directly in the Session workspace.' },
} as const satisfies ParameterSchemaSpec
export type PrepareArgs = InferArgs<typeof prepareArgs>

export const artifactNames = ['prepared.gpkg','segments.csv','audit.csv','qc.json','manifest.json'] as const
const summaryProperties = {
  input_rows:integer,points:integer,objects:integer,segments:integer,collapsed:integer,singletons:integer,reordered:{
    type:'boolean',required:true,
  },
} as const
export const prepareResult = {
  type:'object',additionalProperties:false,properties:{
    schema_version:{ ...text,const:'1' },status:{ ...text,const:'SUCCEEDED' },tool_id:{ ...text,const:'trajectory.prepare' },
    run_id:text,call_id:text,session_id:text,output_dir:text,
    scientific_status:{ ...text,const:'UNVERIFIED' },
    input_identities:{ type:'array',required:true,items:{ type:'object',additionalProperties:false,properties:{
      id:text,sha256:text,bytes:integer,
    } } },
    algorithm_identity:{ type:'object',additionalProperties:false,required:true,properties:{ id:text,gdal:text,proj:text } },
    artifacts:{ type:'array',required:true,items:{ type:'object',additionalProperties:false,properties:{
      path:text,sha256:text,bytes:integer,
    } } },
    summary:{ type:'object',additionalProperties:false,required:true,properties:summaryProperties },
    qc:{ type:'object',additionalProperties:false,required:true,properties:{ status:{ ...text,const:'PASS' },readback:{
      type:'boolean',required:true,
    } } },
    source_evidence:{ ...text,description:'Relative audit CSV path.' },
    limitations:{ type:'array',required:true,items:{ type:'string' } },
  },
} as const satisfies ValueSchemaSpec

export const workerReply = z.discriminatedUnion('status',[
  z.strictObject({ status:z.literal('ok'),summary:z.strictObject({
    input_rows:z.number().int().positive(),points:z.number().int().positive(),objects:z.number().int().positive(),
    segments:z.number().int().positive(),collapsed:z.number().int().nonnegative(),singletons:z.number().int().nonnegative(),
    reordered:z.boolean(),
  }),gdal:z.string(),proj:z.string(),artifacts:z.array(z.strictObject({
    name:z.enum(artifactNames),sha256:z.string().regex(/^[a-f0-9]{64}$/u),bytes:z.number().int().positive(),
  })).length(artifactNames.length) }),
  z.strictObject({ status:z.literal('error'),code:z.enum([
    'INVALID_SCHEMA','FIELD_NOT_ALLOWED','INVALID_TIME','TIMEZONE_ROUNDTRIP_FAILED','CRS_UNSUPPORTED',
    'GEOMETRY_INVALID','DUPLICATE_ROW_ID','DUPLICATE_TIMESTAMP_CONFLICT','BUDGET_EXCEEDED','BACKEND_UNAVAILABLE','QC_FAILED',
  ]) }),
])
