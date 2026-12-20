import type { InferArgs, ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { decodedInput, decodedSourcesSpec } from './decoded-source.ts'
import { receiptFields } from './v8.ts'
import { z } from 'zod'

const string={ type:'string',required:true } as const
const integer={ type:'integer',required:true } as const
const number={ type:'number',required:true } as const
const boolean={ type:'boolean',required:true } as const
const maybeString={ oneOf:[{ type:'string' },{ type:'null' }],required:true } as const
const maybeNumber={ oneOf:[{ type:'number' },{ type:'null' }],required:true } as const
const method={ type:'string',enum:['queen','rook'],required:true } as const

const dataset={
  input_ref:{ ...decodedInput,description:'Approved polygon dataset ID or registered GeoParquet path or decode reference.' },
  layer:{ ...string,description:'Registered GeoPackage layer.' },
  id_field:{ ...string,description:'Registered unique observation identifier.' },
} as const

export const inspectParameters={
  ...dataset,method,row_standardize:{ type:'boolean',description:'Use row-standardized weights. Default true.' },
} as const satisfies ParameterSchemaSpec

export const analyzeParameters={
  ...dataset,value_field:{ ...string,description:'Approved numerical observation field.' },
  weights:{ type:'object',required:true,additionalProperties:false,properties:{ method,row_standardize:boolean } },
  statistic:{ ...string,const:'moran_global' },
  seed:{ ...integer,description:'Explicit unsigned 32-bit seed for permutation replay.' },
  permutations:{ type:'integer',description:'Number of permutations. Minimum 99, compiled default 999, deployment ceiling applies.' },
  multiple_testing:{ type:'string',const:'none',description:'A single global statistic uses no multiple-testing adjustment.' },
  missing_policy:{ type:'string',enum:['exclude','reject'],description:'Exclude and count invalid rows by default, or reject incomplete input.' },
  output_name:{ type:'string',description:'Optional new .json receipt filename directly in the workspace.' },
} as const satisfies ParameterSchemaSpec

export type InspectArgs=InferArgs<typeof inspectParameters>
export type AnalyzeArgs=InferArgs<typeof analyzeParameters>
export type Method=InspectArgs['method']

const weightSummary={
  method,row_standardize:boolean,input_n:integer,effective_n:integer,excluded_geometry:integer,excluded_value:integer,
  islands:integer,island_sample:{ type:'array',items:{ type:'string' },required:true },
  components:integer,directed_edges:integer,degree_min:integer,degree_max:integer,degree_mean:number,
  symmetric_graph:boolean,symmetric_weights:boolean,s0:number,sha256:string,
} as const
const statFields={
  statistic:{ ...string,const:'moran_global' },I:number,expected_I:number,variance_randomization:maybeNumber,
  p_value:number,permutations:integer,extreme:integer,seed:integer,tie_tolerance:number,
  alternative:{ ...string,const:'two_sided_abs_from_expected' },
  multiple_testing:{ ...string,const:'none' },
} as const
const backendFields={ esda:string,libpysal:string,numpy:string,scipy:string,pyogrio:string,gdal:string,geos:string,
  lock_sha256:string } as const

export const resultSchema={
  type:'object',additionalProperties:false,properties:{
    ...receiptFields,
    decodedSources:decodedSourcesSpec,
    readbackSha256: string,
    tool:{ ...string,enum:['spatial.weights.inspect','spatial.pattern.analyze'] },
    plugin:{ ...string,const:'gis-stat-pattern' },pluginVersion:string,sessionId:string,callId:string,
    schema_version:{ ...string,const:'gis-stat-pattern/v1' },status:{ ...string,const:'ok' },run_id:string,
    tool_id:{ ...string,enum:['spatial.weights.inspect','spatial.pattern.analyze'] },
    source:{ type:'object',required:true,additionalProperties:false,properties:{
      id:string,sha256:string,bytes:integer,layer:string,id_field:string,value_field:maybeString,crs:maybeString,
    } },
    weights:{ type:'object',required:true,additionalProperties:false,properties:weightSummary },
    analysis:{ required:true,oneOf:[{ type:'null' },{ type:'object',additionalProperties:false,properties:statFields }] },
    backend:{ type:'object',required:true,additionalProperties:false,properties:backendFields },
    receipt_path:maybeString,receipt_sha256:maybeString,qc:{ ...string,const:'PASS' },scientific_validation:{ ...string,const:'UNVERIFIED' },
    limitations:{ type:'array',items:{ type:'string' },required:true },
  },
} as const satisfies ValueSchemaSpec

const count=z.number().int().nonnegative()
const sha=z.string().regex(/^[a-f0-9]{64}$/u)
export const workerReply=z.discriminatedUnion('status',[
  z.strictObject({
    status:z.literal('ok'),crs:z.string().nullable(),weights:z.strictObject({
      method:z.enum(['queen','rook']),row_standardize:z.boolean(),input_n:count,effective_n:count,excluded_geometry:count,
      excluded_value:count,islands:count,island_sample:z.array(z.string()).max(16),components:count,directed_edges:count,
      degree_min:count,degree_max:count,degree_mean:z.number().nonnegative(),symmetric_graph:z.boolean(),symmetric_weights:z.boolean(),
      s0:z.number().nonnegative(),sha256:sha,
    }),
    analysis:z.strictObject({
      statistic:z.literal('moran_global'),I:z.number(),expected_I:z.number(),variance_randomization:z.number().nonnegative().nullable(),
      p_value:z.number().min(0).max(1),permutations:count,extreme:count,seed:count,tie_tolerance:z.number().positive(),
      alternative:z.literal('two_sided_abs_from_expected'),multiple_testing:z.literal('none'),
    }).nullable(),
    backend:z.strictObject({ esda:z.string(),libpysal:z.string(),numpy:z.string(),scipy:z.string(),pyogrio:z.string(),
      gdal:z.string(),geos:z.string(),lock_sha256:sha }),
  }),
  z.strictObject({ status:z.literal('error'),phase:z.enum(['validating','weights','analyzing','qc']),code:z.enum([
    'INVALID_INPUT','INVALID_GEOMETRY','WEIGHTS_INVALID','ISLANDS_PRESENT','CONSTANT_FIELD',
    'DEPENDENCY_UNAVAILABLE','RESOURCE_LIMIT','INSUFFICIENT_SAMPLE','QC_FAILED',
  ]) }),
])
