import type { InferArgs, ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { decodedSourcesSpec, rasterSource } from './decoded-source.ts'
import { receiptFields } from './v8.ts'
import { z } from 'zod'

const text={ type:'string',required:true } as const
const integer={ type:'integer',required:true } as const
const truth={ type:'boolean',required:true } as const
const numbers={ type:'array',items:{ type:'number' },required:true } as const
export const parameters={
  schema_version:{ ...text,const:'1' },
  observations:{ type:'array',required:true,items:{ type:'object',additionalProperties:false,properties:{
    asset_ref:{ ...rasterSource,description:'Registered observation ID, raster path or decode receipt.' },band:integer,
    acquired_at:{ ...text,description:'Registered RFC3339 acquisition instant with explicit UTC offset.' },
    qa_ref:{ ...rasterSource,description:'Paired binary QA mask ID, raster path or decode receipt.' },
  } } },
  window:{ type:'object',additionalProperties:false,required:true,properties:{
    start:text,end:text,step_seconds:{ ...integer,description:'Fixed UTC bucket duration, in whole seconds.' },
  } },
  operation:{ ...text,enum:['count','mean'] },
  measurement_kind:{ ...text,enum:['intensive','extensive'] },
  unit:text,
  min_valid:{ ...integer,description:'Minimum valid observations to define a cell value.' },
  output_dir:{ ...text,description:'New directory name under the approved Session runs directory.' },
} as const satisfies ParameterSchemaSpec

export type CubeArgs=InferArgs<typeof parameters>

const grids={
  width:integer,height:integer,wkt:text,affine:numbers,pixel_support:{ ...text,const:'Area' },sha256:text,
} as const
const axis={ start_utc:text,end_utc:text,step_seconds:integer,bins:integer } as const
const totals={
  observations:integer,bins:integer,empty_bins:integer,output_cells:integer,n_total:integer,
  n_valid:integer,n_excluded_qa:integer,n_nodata:integer,unsupported_cells:integer,
} as const
const versions={ xarray:text,rasterio:text,netcdf4:text,numpy:text,gdal:text,proj:text,lock_sha256:text } as const
export const artifacts=['cube.nc','qa.tif','qc.json','manifest.json'] as const

export const resultSchema={
  type:'object',additionalProperties:false,properties:{
    ...receiptFields, decodedSources:decodedSourcesSpec,
    tool: { ...text, const: 'cube.aggregate_rasters' }, plugin: { ...text, const: 'gis-time-cube' }, pluginVersion: text,
    sessionId: text, callId: text, cube: text, qa: text, manifest: text,
    schema_version:{ ...text,const:'1' },status:{ ...text,const:'SUCCEEDED' },
    tool_id:{ ...text,const:'cube.aggregate_rasters' },run_id:text,session_id:text,call_id:text,output_dir:text,
    operation:{ ...text,enum:['count','mean'] },unit:text,variable:text,
    grid_identity:{ type:'object',additionalProperties:false,required:true,properties:grids },
    time_axis:{ type:'object',additionalProperties:false,required:true,properties:axis },
    summary:{ type:'object',additionalProperties:false,required:true,properties:totals },
    backend:{ type:'object',additionalProperties:false,required:true,properties:versions },
    source_evidence:text,
    artifacts:{ type:'array',required:true,items:{ type:'object',additionalProperties:false,properties:{
      path:text,sha256:text,bytes:integer,
    } } },
    qc:{ type:'object',additionalProperties:false,required:true,properties:{ status:{ ...text,const:'PASS' },readback:truth } },
    scientific_status:{ ...text,const:'UNVERIFIED' },
    limitations:{ type:'array',required:true,items:{ type:'string' } },
  },
} as const satisfies ValueSchemaSpec

const n=z.number().int().nonnegative()
const sha=z.string().regex(/^[a-f0-9]{64}$/u)
export const workerReply=z.discriminatedUnion('status',[
  z.strictObject({
    status:z.literal('ok'),variable:z.string(),unit:z.string(),
    grid:z.strictObject({ width:n,height:n,wkt:z.string().max(16384),affine:z.array(z.number()).length(6),
      pixel_support:z.literal('Area'),sha256:sha }),
    axis:z.strictObject({ start_utc:z.string(),end_utc:z.string(),step_seconds:n,bins:n }),
    summary:z.strictObject({ observations:n,bins:n,empty_bins:n,output_cells:n,n_total:n,n_valid:n,n_excluded_qa:n,n_nodata:n,
      unsupported_cells:n }),
    backend:z.strictObject({ xarray:z.string(),rasterio:z.string(),netcdf4:z.string(),numpy:z.string(),gdal:z.string(),
      proj:z.string(),lock_sha256:sha }),
    artifacts:z.array(z.strictObject({ name:z.enum(artifacts),sha256:sha,bytes:z.number().int().positive() })).length(artifacts.length),
  }),
  z.strictObject({ status:z.literal('error'),code:z.enum([
    'INVALID_SCHEMA','INVALID_TIME','INVALID_INTERVAL','DUPLICATE_TIMESTAMP','GRID_MISMATCH','CRS_UNSUPPORTED',
    'FIELD_NOT_ALLOWED','QA_REQUIRED','UNIT_INCOMPATIBLE','INPUT_CHANGED','BUDGET_EXCEEDED','BACKEND_UNAVAILABLE','QC_FAILED',
  ]) }),
])
