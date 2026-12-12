import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { prepareArgs,prepareResult } from './contract.ts'
import { TrajectoryRunner } from './runner.ts'

/** Approved source mapping and projected processing bounds. */
export interface Dataset {
  id:string
  path:string
  layer:string
  row_id:string
  object_id:string
  observed_at:string
  epsg:number
  bounds:number[]
}

/** Host registration and finite preparation budgets. */
export interface Config {
  workspaceRoot:string
  datasets:Dataset[]
  gdalVersion:string
  python:string
  bubblewrap:string
  maxSourceBytes:number
  maxOutputBytes:number
  maxRows:number
  maxObjects:number
  maxSegments:number
  timeoutMs:number
}

export const name='gis-trajectory'
export const inject=['sessions','tools','subprocess','sandboxPolicy']
export const Config:z<Config>=z.object({
  workspaceRoot:z.string().required(),
  gdalVersion:z.string().required(),
  python:z.string().default('/usr/bin/python3'),
  bubblewrap:z.string().default('/usr/bin/bwrap'),
  datasets:z.array(z.object({
    id:z.string().required(),path:z.string().required(),layer:z.string().required(),
    row_id:z.string().required(),object_id:z.string().required(),observed_at:z.string().required(),
    epsg:z.number().required(),bounds:z.array(z.number()).required(),
  })).required(),
  maxSourceBytes:z.number().step(1).min(512).max(134_217_728).default(16_777_216),
  maxOutputBytes:z.number().step(1).min(32_768).max(134_217_728).default(16_777_216),
  maxRows:z.number().step(1).min(1).max(200_000).default(20_000),
  maxObjects:z.number().step(1).min(1).max(20_000).default(2000),
  maxSegments:z.number().step(1).min(1).max(100_000).default(10_000),
  timeoutMs:z.number().step(1).min(1).max(180_000).default(30_000),
})

/** @param ctx - native Session, Tool, sandbox policy and local subprocess services. @param config - trusted deployment registration. */
export async function apply(ctx:Context,config:Config):Promise<void> {
  const runner=new TrajectoryRunner(ctx,config)
  await runner.preflight()
  const tool=defineTool({
    name:'trajectory.prepare',
    description:'Prepare an approved 2D GeoPackage trajectory. Normalize timestamps to UTC, audit duplicates, and split each object only when its observation gap exceeds the threshold. Preserves single-point segments. Writes prepared points, segment and source audit tables, QC and a manifest to a new workspace directory.',
    parameters:prepareArgs,
    output:{
      schema:prepareResult,
      render:(_args,value)=>[{type:'text',text:JSON.stringify({
        status:value.status,output_dir:value.output_dir,summary:value.summary,manifest:value.output_dir+'/manifest.json',
        scientific_status:value.scientific_status,
      })}],
    },
    execute:(args,exec)=>runner.execute(args,exec),
  })
  ctx.effect(()=>{
    const unregister=ctx.tools.register(tool)
    return async()=>{unregister();await runner.dispose()}
  })
}
