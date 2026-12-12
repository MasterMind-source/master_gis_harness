import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { parameters,resultSchema } from './contract.ts'
import { CubeRunner } from './runner.ts'

/** Approved observation, acquired instant, variable and paired QA mask. */
export interface Asset {
  id:string
  path:string
  band:number
  acquiredAt:string
  qaId:string
  variable:string
  unit:string
  measurementKind:'intensive'|'extensive'
}

/** Approved 0/1 QA raster and source rule. */
export interface Mask { id:string; path:string; rule:string }

/** Deployment roots, registrations and ceilings for one isolated cube operation. */
export interface Config {
  workspaceRoot:string
  backendRoot:string
  assets:Asset[]
  masks:Mask[]
  python:string
  bubblewrap:string
  maxObservations:number
  maxInputBytes:number
  maxCellsPerGrid:number
  maxCellObservations:number
  maxOutputCells:number
  maxBins:number
  maxOutputBytes:number
  timeoutMs:number
}

export const name='gis-time-cube'
export const inject=['sessions','tools','subprocess','sandboxPolicy']
export const Config:z<Config>=z.object({
  workspaceRoot:z.string().required(),backendRoot:z.string().required(),
  assets:z.array(z.object({
    id:z.string().required(),path:z.string().required(),band:z.number().step(1).min(1).max(65535).required(),
    acquiredAt:z.string().required(),qaId:z.string().required(),variable:z.string().required(),unit:z.string().required(),
    measurementKind:z.union(['intensive','extensive'] as const).required(),
  })).required(),
  masks:z.array(z.object({id:z.string().required(),path:z.string().required(),rule:z.string().required()})).required(),
  python:z.string().default('/usr/bin/python3'),bubblewrap:z.string().default('/usr/bin/bwrap'),
  maxObservations:z.number().step(1).min(1).max(1000).default(32),
  maxInputBytes:z.number().step(1).min(1024).max(268_435_456).default(64_000_000),
  maxCellsPerGrid:z.number().step(1).min(1).max(4_000_000).default(300_000),
  maxCellObservations:z.number().step(1).min(1).max(40_000_000).default(3_000_000),
  maxOutputCells:z.number().step(1).min(1).max(16_000_000).default(3_000_000),
  maxBins:z.number().step(1).min(1).max(1000).default(128),
  maxOutputBytes:z.number().step(1).min(16_384).max(201_326_592).default(48_000_000),
  timeoutMs:z.number().step(1).min(1).max(180_000).default(45_000),
})

/** @param ctx - native Session, process, sandbox and tool services. @param config - trusted deployment approval and limits. */
export async function apply(ctx:Context,config:Config):Promise<void> {
  const runner=new CubeRunner(ctx,config)
  await runner.preflight()
  const tool=defineTool({
    name:'cube.aggregate_rasters',
    description:'Build a local NetCDF time cube from registered same-grid GeoTIFF observations and their approved binary QA masks. Uses fixed half-open UTC bins, valid count or unweighted mean, and explicit minimum support. Writes a cube, QC and manifest in a new workspace directory.',
    parameters,
    output:{schema:resultSchema,render:(_args,value)=>[{type:'text',text:JSON.stringify({
      status:value.status,variable:value.variable,operation:value.operation,unit:value.unit,time_axis:value.time_axis,
      summary:value.summary,cube:value.output_dir+'/cube.nc',manifest:value.output_dir+'/manifest.json',
      scientific_status:value.scientific_status,
    })}]},
    execute:(args,exec)=>runner.execute(args,exec),
  })
  ctx.effect(()=>{
    const unregister=ctx.tools.register(tool)
    return async()=>{unregister();await runner.dispose()}
  })
}
