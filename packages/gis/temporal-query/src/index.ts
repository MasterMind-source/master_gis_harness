import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { parameters, resultSchema } from './contract.ts'
import { QueryRunner } from './runner.ts'

/** One workspace-local schema and its authorized result projection. */
export interface Dataset {
  id: string
  path: string
  table: string
  primaryKey: string
  timeField?: string
  validFrom?: string
  validTo?: string
  allowOpenEnd: boolean
  returnFields: string[]
}

/** Host-controlled input, output and execution limits. */
export interface Config {
  workspaceRoot: string
  datasets: Dataset[]
  python: string
  bubblewrap: string
  maxSourceBytes: number
  maxRows: number
  maxResultBytes: number
  timeoutMs: number
}

export const name = 'gis-temporal-query'
export const inject = ['sessions','tools','subprocess']
export const Config: z<Config> = z.object({
  workspaceRoot:z.string().required(),
  python:z.string().default('/usr/bin/python3'),
  bubblewrap:z.string().default('/usr/bin/bwrap'),
  datasets:z.array(z.object({
    id:z.string().required(),path:z.string().required(),table:z.string().required(),primaryKey:z.string().required(),
    timeField:z.string(),validFrom:z.string(),validTo:z.string(),allowOpenEnd:z.boolean().default(false),
    returnFields:z.array(z.string()).default([]),
  })).required(),
  maxSourceBytes:z.number().step(1).min(512).max(134_217_728).default(16_777_216),
  maxRows:z.number().step(1).min(1).max(1_000_000).default(100_000),
  maxResultBytes:z.number().step(1).min(1024).max(1_048_576).default(65_536),
  timeoutMs:z.number().step(1).min(1).max(60_000).default(10_000),
})

/** @param ctx - native Session store, tool registry, and local subprocess owner. @param config - trusted deployment registration. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const runner = new QueryRunner(ctx, config)
  await runner.preflight()
  const tool = defineTool({
    name:'temporal.query_features',
    description:'Query a registered local dataset by a half-open time window. Filter an instant, or overlap or contain the window using registered validity fields. Returns bounded attribute pages in UTC time and integer ID order. Continue with the supplied cursor. Use null for spatial, CRS and output options.',
    parameters,
    output:{
      schema:resultSchema,
      render:(_args,value)=>[{
        type:'text',
        text:JSON.stringify({
          dataset_identity:value.dataset_identity,temporal_semantics:value.temporal_semantics,
          matched_count:value.matched_count,returned:value.returned,features:value.features,next_cursor:value.next_cursor,
        }),
      }],
    },
    execute:(args,exec)=>runner.execute(args,exec),
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(tool)
    return async () => { unregister(); await runner.dispose() }
  })
}
