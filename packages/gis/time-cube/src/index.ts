import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session'

import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { parameters,resultSchema } from './contract.ts'
import { CubeRunner } from './runner.ts'

/** Approved observation, acquired instant, variable and paired QA mask. */
export interface Asset {
  /** Stable identifier used to reference this registration. */
  id:string
  /** Path of the registered input. */
  path:string
  /** Band selected from the registered raster. */
  band:number
  /** Acquisition timestamp of this observation. */
  acquiredAt:string
  /** Quality mask associated with this asset. */
  qaId:string
  /** Variable represented by the selected band. */
  variable:string
  /** Measurement unit of the registered values. */
  unit:string
  /** Measurement kind specified by the data provider. */
  measurementKind:'intensive'|'extensive'
}

/** Approved 0/1 QA raster and source rule. */
export interface Mask {
  /** Stable identifier used to reference this registration. */
  id:string
  /** Path of the registered input. */
  path:string
  /** Mask interpretation applied to input cells. */
  rule:string }

/** Deployment roots, registrations and ceilings for one isolated cube operation. */
export interface Config {
  /** Authorized root for Session files. */
  workspaceRoot:string
  /** Root directory of the approved backend files. */
  backendRoot:string
  /** Input assets available to this deployment. */
  assets:Asset[]
  /** Registered validity masks. */
  masks:Mask[]
  /** Python executable for the configured worker. */
  python:string
  /** Legacy configuration field. The shared runner selects isolation. */
  bubblewrap?:string
  /** Optional sandbox memory tier in GiB. */
  memoryTierGiB?: 1 | 2 | 4 | null
  /** Optional sandbox staging quota in bytes. */
  stagingBytes?: number | null
  /** Maximum observations allowed by the deployment. */
  maxObservations:number
  /** Maximum input bytes allowed by the deployment. */
  maxInputBytes:number
  /** Maximum cells per grid allowed by the deployment. */
  maxCellsPerGrid:number
  /** Maximum cell observations allowed by the deployment. */
  maxCellObservations:number
  /** Maximum output cells allowed by the deployment. */
  maxOutputCells:number
  /** Maximum bins allowed by the deployment. */
  maxBins:number
  /** Maximum output bytes allowed by the deployment. */
  maxOutputBytes:number
  /** Execution deadline in milliseconds. */
  timeoutMs:number
}

export const name='gis-time-cube'
export const inject=['sessions', 'tools', 'sandboxPolicy']
export const Config:z<Config>=z.object({
  workspaceRoot:z.string().required(),backendRoot:z.string().required(),
  assets:z.array(z.object({
    id:z.string().required(),path:z.string().required(),band:z.number().step(1).min(1).max(65535).required(),
    acquiredAt:z.string().required(),qaId:z.string().required(),variable:z.string().required(),unit:z.string().required(),
    measurementKind:z.union(['intensive','extensive'] as const).required(),
  })).required(),
  masks:z.array(z.object({ id:z.string().required(),path:z.string().required(),rule:z.string().required() })).required(),
  python:z.string().default('/usr/bin/python3'),bubblewrap:z.string(),
  memoryTierGiB:z.union([z.const(1),z.const(2),z.const(4)]),
  stagingBytes:z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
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
    description:'Build a local NetCDF time cube from registered same-grid GeoTIFF observations and their approved binary QA masks. Uses fixed half-open UTC bins, valid count or unweighted mean, and explicit minimum support. Writes a cube, QC and manifest in a new workspace directory.'
      + ' For a custom algorithm, call gis_extension_run_operator with capability_tag "time_cube" or choose an approved extension_id for that tag.'
      + ' Forward snapshot_id when pinned, map artifact paths to inputs by alias, and pass the operator parameters in params.',
    parameters,
    output:{ schema:resultSchema,render:(_args,value)=>[{ type:'text',text:JSON.stringify(value) }] },
    execute:(args,exec)=>runner.execute(args,exec),
  })
  ctx.effect(()=>{
    const unregister=ctx.tools.register(tool)
    return async()=>{unregister();await runner.dispose()}
  })
}
