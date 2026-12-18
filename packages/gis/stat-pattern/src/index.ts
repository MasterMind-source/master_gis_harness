import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { analyzeParameters,inspectParameters,resultSchema } from './contract.ts'
import { StatRunner } from './runner.ts'

/** Registered polygon snapshot and the scalar fields exposed to analysis. */
export interface Dataset {
  /** Stable identifier used to reference this registration. */
  id:string
  /** Path of the registered input. */
  path:string
  /** Layer selected from the registered dataset. */
  layer:string
  /** Column containing id values. */
  idField:string
  /** Value fields specified by the data provider. */
  valueFields:string[]
}

/** Opt-in backend directory and resource ceilings for both tools. */
export interface Config {
  /** Authorized root for Session files. */
  workspaceRoot:string
  /** Root directory of the approved backend files. */
  backendRoot:string
  /** Dataset registrations available to this deployment. */
  datasets:Dataset[]
  /** Python executable for the configured worker. */
  python:string
  /** Bubblewrap executable used for process isolation. */
  bubblewrap:string
  /** Maximum source bytes allowed by the deployment. */
  maxSourceBytes:number
  /** Maximum features allowed by the deployment. */
  maxFeatures:number
  /** Maximum vertices allowed by the deployment. */
  maxVertices:number
  /** Maximum directed edges allowed by the deployment. */
  maxDirectedEdges:number
  /** Maximum permutations allowed by the deployment. */
  maxPermutations:number
  /** Permutation count used when a request omits it. */
  defaultPermutations:number
  /** Maximum edge traversals allowed by the deployment. */
  maxEdgeTraversals:number
  /** Maximum output bytes allowed by the deployment. */
  maxOutputBytes:number
  /** Execution deadline in milliseconds. */
  timeoutMs:number
}

export const name='gis-stat-pattern'
export const inject=['sessions','tools','subprocess','sandboxPolicy']
export const Config:z<Config>=z.object({
  workspaceRoot:z.string().required(),backendRoot:z.string().required(),
  datasets:z.array(z.object({
    id:z.string().required(),path:z.string().required(),layer:z.string().required(),
    idField:z.string().required(),valueFields:z.array(z.string()).required(),
  })).required(),
  python:z.string().default('/usr/bin/python3'),bubblewrap:z.string().default('/usr/bin/bwrap'),
  maxSourceBytes:z.number().step(1).min(512).max(134_217_728).default(16_777_216),
  maxFeatures:z.number().step(1).min(4).max(25_000).default(2000),
  maxVertices:z.number().step(1).min(20).max(8_000_000).default(500_000),
  maxDirectedEdges:z.number().step(1).min(1).max(2_000_000).default(100_000),
  maxPermutations:z.number().step(1).min(99).max(99_999).default(9999),
  defaultPermutations:z.number().step(1).min(99).max(99_999).default(999),
  maxEdgeTraversals:z.number().step(1).min(100).max(1_000_000_000).default(20_000_000),
  maxOutputBytes:z.number().step(1).min(2048).max(262_144).default(16_384),
  timeoutMs:z.number().step(1).min(1).max(120_000).default(25_000),
})

/** @param ctx - native Session, policy, process and tool services. @param config - trusted registrations. */
export async function apply(ctx:Context,config:Config):Promise<void> {
  const runner=new StatRunner(ctx,config)
  await runner.preflight()
  const inspect=defineTool({
    name:'spatial.weights.inspect',
    description:'Inspect exact Queen or Rook contiguity on a registered polygon layer. Reports degrees, components, isolated observations and row standardization.',
    parameters:inspectParameters,
    output:{ schema:resultSchema,render:(_args,value)=>[{ type:'text',text:JSON.stringify({
      source:value.source.id,method:value.weights.method,observations:value.weights.effective_n,
      excluded_geometry:value.weights.excluded_geometry,islands:value.weights.islands,
      components:value.weights.components,directed_edges:value.weights.directed_edges,
      row_standardize:value.weights.row_standardize,
    }) }] },
    execute:(args,exec)=>runner.inspect(args,exec),
  })
  const analyze=defineTool({
    name:'spatial.pattern.analyze',
    description:'Estimate global Moran’s I on a registered polygon attribute using Queen or Rook contiguity and seeded permutations. Returns one global statistic with a two-sided pseudo-p value. An optional new JSON receipt records QC and sources.',
    parameters:analyzeParameters,
    output:{ schema:resultSchema,render:(_args,value)=>[{ type:'text',text:JSON.stringify({
      source:value.source.id,weights:{ method:value.weights.method,observations:value.weights.effective_n,
        excluded_geometry:value.weights.excluded_geometry,excluded_value:value.weights.excluded_value,
        components:value.weights.components,row_standardize:value.weights.row_standardize },
      analysis:value.analysis,receipt_path:value.receipt_path,scientific_validation:value.scientific_validation,
    }) }] },
    execute:(args,exec)=>runner.analyze(args,exec),
  })
  ctx.effect(function* () {
    yield ()=>runner.dispose()
    yield ctx.tools.register(inspect)
    yield ctx.tools.register(analyze)
  })
}
