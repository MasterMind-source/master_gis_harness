/** Static connected water-level scenario request and receipt. @module */
import { GisHarnessError } from '@deepseek-ai/dsh-gis-workbench-policy'
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import type { InferArgs, InferValue } from '@deepseek-ai/dsh-tools'
import type { Config } from './index.ts'
const text={ type:'string',required:true } as const
const number={ type:'number',required:true } as const
const integer={ type:'integer',required:true } as const
const yes={ type:'boolean',const:true,required:true } as const
const item={ type:'object',additionalProperties:false,required:true } as const
const file={ ...item,properties:{ path:text,sha256:text,sizeBytes:integer } } as const
const artifact={ ...file,properties:{ ...file.properties,mediaType:text } } as const
export const floodTool='hydro.flood_scenario'
export const parameters={
  model:{ ...text,const:'connected_static_water_level' },
  dem:{ ...text,description:'Workspace-relative single-band metre DEM GeoTIFF.' },
  target_water_level:{ ...number,description:'Static water level in the declared metre vertical reference.' },
  vertical_reference:{ ...item,properties:{ vertical_unit:{ ...text,const:'m' },vertical_datum:text,horizontal_crs:text,source_ref:text } },
  seed:{ ...item,properties:{ x:number,y:number,crs:text,source_ref:text } },
  neighbourhood:{ ...text,const:'eight_connected' },
  mask_policy:{ ...text,const:'preserve_dem_valid_mask' },
  output_dir:{ ...text,description:'New ASCII directory name directly under the Session workspace.' },
  resource_profile:{ ...text,const:'deployment_default' },
} as const
const scenario={ ...item,properties:{ targetWaterLevel:number,verticalUnit:{ ...text,const:'m' },verticalDatum:text,seedX:number,seedY:number,row:integer,column:integer,snapDistancePixel:{ ...number,const:0 },connectivity:{ ...text,const:'eight_connected' } } } as const
const summary={ ...item,properties:{ validCellCount:integer,wettedCellCount:integer,wettedAreaM2:number,maxDepth:number,depthUnit:{ ...text,const:'m' } } } as const
const qc={ ...item,properties:{ status:{ ...text,const:'PASSED' },readbackPassed:yes,gridUnchanged:yes,wetMaskDomainChecked:yes,depthDomainChecked:yes,seedChecked:yes,boundaryTruncated:{ type:'boolean',required:true } } } as const
export const outputSchema={ type:'object',additionalProperties:false,properties:{ success:yes,tool:{ ...text,const:floodTool },sessionId:text,callId:text,plugin:{ ...text,const:'gis-hydro-flood' },pluginVersion:{ ...text,const:'1.0.0' },method:{ ...text,const:'GRASS r.lake 8.4.1' },model:{ ...text,const:'connected_static_water_level' },source:file,scenario,outputs:{ type:'object',additionalProperties:false,required:true,properties:{ wetMask:{ ...artifact,properties:{ ...artifact.properties,mediaType:{ ...text,const:'image/tiff' } } },relativeDepth:{ ...artifact,properties:{ ...artifact.properties,mediaType:{ ...text,const:'image/tiff' } } },manifest:{ ...artifact,properties:{ ...artifact.properties,mediaType:{ ...text,const:'application/json' } } },qc:{ ...artifact,properties:{ ...artifact.properties,mediaType:{ ...text,const:'application/json' } } } } },summary,qc,limitations:{ type:'array',items:{ type:'string' },required:true },execution:{ ...item,properties:{ state:{ ...text,const:'completed' } } } } } as const
export type Request={ tool:typeof floodTool;args:InferArgs<typeof parameters> }
export type Receipt=InferValue<typeof outputSchema>
export interface CallIdentity{ sessionId:string;callId:string }
const receiptSchema=valueSchemaSpecToJsonSchema(outputSchema)
export function failure(code:string,message:string):Error{return new GisHarnessError(`${code}: ${message}`,code)}
export function parseReceipt(value:unknown,request:Request,identity:CallIdentity,config:Config):Receipt{
  const invalid=():never=>{throw failure('CONTRACT','Invalid flood scenario receipt; inspect the destination before retrying')}
  if(validateJsonSchemaValue(receiptSchema,value,'').length)invalid(); const r=value as Receipt; const root=request.args.output_dir; const match=(e:Receipt['source'],p:string,b:number)=>e.path===p&&/^[a-f0-9]{64}$/.test(e.sha256)&&Number.isSafeInteger(e.sizeBytes)&&e.sizeBytes>0&&e.sizeBytes<=b; const bytes=Object.values(r.outputs).reduce((n,e)=>n+e.sizeBytes,0)
  if(r.sessionId!==identity.sessionId||r.callId!==identity.callId||!match(r.source,request.args.dem,config.maxFileBytes)||!match(r.outputs.wetMask,`${root}/wet-mask.tif`,config.maxOutputBytes)||!match(r.outputs.relativeDepth,`${root}/depth.tif`,config.maxOutputBytes)||!match(r.outputs.manifest,`${root}/manifest.json`,config.maxOutputBytes)||!match(r.outputs.qc,`${root}/qc.json`,config.maxOutputBytes)||bytes>config.maxOutputBytes||r.summary.validCellCount<1||r.summary.wettedCellCount<1||r.summary.wettedCellCount>r.summary.validCellCount||r.summary.wettedAreaM2<=0||r.summary.maxDepth<=0)invalid(); return r
}
