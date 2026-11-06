/** Host-approved, fixed GeoPackage attribute query plugin. @module */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { QueryRunner } from './runner.ts'

export const name = 'dsh-gis-spatial-db'
export const inject = ['tools', 'subprocess']
/** Host-controlled paths and execution deadline; never model arguments. */
export interface Config { python: string; catalog: string; workspaceRoot: string; runtimeRoot: string; timeoutMs: number }
export const Config: z<Config> = z.object({ python: z.string().required(), catalog: z.string().required(), workspaceRoot: z.string().required(), runtimeRoot: z.string().required(), timeoutMs: z.number().required() })

/** @param ctx - Native registry and managed subprocess provider. @param config - Trusted deployment configuration. */
export function apply(ctx: Context, config: Config): void {
  const runner = new QueryRunner(ctx, config, fileURLToPath(new URL('./backend.py', import.meta.url)))
  const tool = defineTool({
    name: 'gis_spatial_db.query',
    description: 'Query approved local GeoPackage attributes with fixed comparisons. Returns typed rows, source identity and QC; creates one new JSON artifact. Scientific suitability remains unverified.',
    parameters: {
      datasetRef: { type: 'string', required: true, description: 'Host-approved dataset reference; not a path.' },
      layerRef: { type: 'string', required: true, description: 'Host-approved layer reference.' },
      columns: { type: 'array', required: true, items: { type: 'string' }, description: '1–20 unique approved attribute columns.' },
      filters: { type: 'array', required: true, description: 'Up to 8 distinct columns; int64 values use decimal strings. is_null omits value; in accepts 1–50 scalars.', items: { type: 'object', additionalProperties: false, properties: { column: { type: 'string', required: true }, op: { type: 'string', required: true, enum: ['eq', 'lt', 'lte', 'gt', 'gte', 'in', 'is_null'] }, value: { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'array', items: { oneOf: [{ type: 'string' }, { type: 'number' }] } }] } } } },
      limit: { type: 'integer', required: true, description: '1–500 rows in stable integer primary-key order.' },
      output: { type: 'string', required: true, description: 'New ASCII filename ending .json in the authenticated workspace; no directories.' },
    },
    output: { schema: { type: 'object', additionalProperties: true, properties: { success: { type: 'boolean', const: true, required: true }, tool: { type: 'string', const: 'gis_spatial_db.query', required: true } } }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
    async execute(args, exec) {
      if (!exec.agent) throw new Error('WORKSPACE_REQUIRED: Native Session required')
      return runner.query(args, { sessionId: exec.agent.id, callId: exec.callId, cwd: exec.agent.session.header.cwd, signal: exec.signal }) as Promise<{ success: true; tool: 'gis_spatial_db.query' } & Record<string, import('@deepseek-ai/dsh-util-values').JsonValue>>
    },
  })
  ctx.effect(() => { const unregister = ctx.tools.register(tool); return async () => { unregister(); await runner.dispose() } })
}
