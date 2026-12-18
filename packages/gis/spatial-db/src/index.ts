/** Host-approved, fixed GeoPackage attribute query plugin. @module */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { resultSchema } from './result.ts'
import type { QueryResult } from './result.ts'
import { QueryRunner } from './runner.ts'

export const name = 'dsh-gis-spatial-db'
export const inject = ['tools', 'subprocess']
/** Host-controlled paths and execution deadline; never model arguments. */
export interface Config {
  /** Python executable for the configured worker. */
  python: string
  /** Bubblewrap executable used for process isolation. */
  bubblewrap: string
  /** Operator-supplied catalog for this deployment. */
  catalog: string
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Directory containing the approved worker runtime. */
  runtimeRoot: string
  /** Execution deadline in milliseconds. */
  timeoutMs: number }
export const Config: z<Config> = z.object({ python: z.string().required(), bubblewrap: z.string().required(),
  catalog: z.string().required(), workspaceRoot: z.string().required(), runtimeRoot: z.string().required(),
  timeoutMs: z.number().required() })

/** @param ctx - Native registry and managed subprocess provider. @param config - Trusted deployment configuration. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const runner = new QueryRunner(ctx, config, fileURLToPath(new URL('./backend.py', import.meta.url)))
  await runner.preflight()
  const tool = defineTool({
    name: 'gis_spatial_db.query',
    description: 'Query approved local GeoPackage attributes with fixed comparisons. Returns typed rows, source identity and QC; creates one new JSON artifact. Scientific suitability remains unverified.',
    parameters: {
      datasetRef: { type: 'string', required: true, description: 'Host-approved dataset reference; ASCII lowercase id: ^[a-z][a-z0-9_-]{0,63}$; not a path.' },
      layerRef: { type: 'string', required: true, description: 'Host-approved layer reference; ASCII lowercase id: ^[a-z][a-z0-9_-]{0,63}$.' },
      columns: { type: 'array', required: true, items: { type: 'string' }, description: '1–20 unique approved columns, each ^[a-z][a-z0-9_]{0,62}$.' },
      filters: { type: 'array', required: true, description: 'Up to 8 distinct approved columns; column ids match ^[a-z][a-z0-9_]{0,62}$. int64 uses decimal strings. in accepts 1–50 matching scalars.', items: { oneOf: [
        { type: 'object', additionalProperties: false, properties: { column: { type: 'string', required: true }, op: { type: 'string', const: 'is_null', required: true } } },
        { type: 'object', additionalProperties: false, properties: { column: { type: 'string', required: true }, op: { type: 'string', const: 'in', required: true }, value: { type: 'array', required: true, items: { oneOf: [{ type: 'string' }, { type: 'number' }] } } } },
        { type: 'object', additionalProperties: false, properties: { column: { type: 'string', required: true }, op: { type: 'string', enum: ['eq','lt','lte','gt','gte'], required: true }, value: { required: true, oneOf: [{ type: 'string' }, { type: 'number' }] } } },
      ] } },
      limit: { type: 'integer', required: true, description: '1–500 rows in stable integer primary-key order.' },
      output: { type: 'string', required: true, description: 'New ASCII filename ^[A-Za-z][A-Za-z0-9_-]{0,63}\\.json$; no directories.' },
    },
    output: { schema: resultSchema, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
    async execute(args, exec) {
      if (!exec.agent) throw new Error('WORKSPACE_REQUIRED: Native Session required')
      return runner.query(args, { sessionId: exec.agent.id, callId: exec.callId, cwd: exec.agent.session.header.cwd,
        signal: exec.signal }) as Promise<QueryResult>
    },
  })
  ctx.effect(() => { const unregister = ctx.tools.register(tool); return async () => { unregister(); await runner.dispose() } })
}
