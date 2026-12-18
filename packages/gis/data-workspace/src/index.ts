/** Session-scoped GIS workspace tools. @module */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { WorkspaceAdapter } from './workspace.ts'
/** Deployment page and path budgets. */
export interface Config {
  /** Maximum entries allowed by the deployment. */
  maxEntries: number
  /** Maximum path length allowed by the deployment. */
  maxPathLength: number
  /** Execution deadline in milliseconds. */
  timeoutMs: number }
/** Maximum page size, path length and cooperative timeout. */
export const Config: z<Config> = z.object({
  maxEntries: z.number().step(1).min(1).max(200).default(50),
  maxPathLength: z.number().step(1).min(64).max(4096).default(1024),
  timeoutMs: z.number().step(1).min(1).max(60000).default(15000),
})
/** Canonical Plugin identity. */
export const name = 'gis-data-workspace'
/** Existing Host services. */
export const inject = ['tools', 'fs', 'sessions', 'sandboxPolicy']
/** Register unique native Tools and fiber-owned cancellation.
 * @param ctx - native Host context.
 * @param config - validated deployment budgets.
 */
export function apply(ctx: Context, config: Config): void {
  const adapter = new WorkspaceAdapter(ctx, config)
  ctx.effect(() => () => adapter.dispose())
  const output = { schema: { type: 'object', additionalProperties: true } as const, render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }] }
  const path = { type: 'string' as const, required: true as const, description: 'Workspace-relative path. Use . for root. No traversal, encoding, absolute paths or symlinks.' }
  const metadata = { type: 'object' as const, additionalProperties: false, properties: { label: { type: 'string' as const }, note: { type: 'string' as const } }, description: 'Optional unverified user label and note, each at most 512 printable characters.' }
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'workspace.discover', description: 'List one Session workspace directory as a bounded page. Extension candidates are hints, never GIS validation.',
    parameters: {
      path,
      offset: { type: 'integer', description: 'Zero-based position in native directory order, 0 to 1000000. Follow nextOffset until null.' },
      limit: { type: 'integer', description: `Number of directory entries to inspect, 1 to ${config.maxEntries}. Defaults to the maximum. Omitted entries count toward this limit.` },
      version: { type: 'string', description: 'Previous directory version required for nonzero offsets. Restart on stale.' },
    }, output,
    async execute(args, exec) { return adapter.run('discover', args, exec) },
  })))
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'workspace.reference', description: 'Create an authorized Session file resource reference. Optional layer and metadata remain unverified annotations; no registry is created.',
    parameters: { path, layer: { type: 'string', description: 'Optional explicit layer key, 1–256 printable characters; not checked against file contents.' }, metadata }, output,
    async execute(args, exec) { return adapter.run('reference', args, exec) },
  })))
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'workspace.resolve', description: 'Reauthorize a DatasetRef and check opaque freshness in the executing Session. Returns a canonical native consumer path. Missing, stale and unauthorized fail distinctly.',
    parameters: { ref: { type: 'object', required: true, additionalProperties: true, properties: { uri: { type: 'string', required: true }, version: { type: 'string', required: true }, layer: { type: 'string' }, metadata } } }, output,
    async execute(args, exec) { return adapter.run('resolve', args, exec) },
  })))
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'workspace.initializeDirectory', description: 'Initialize a workspace directory by creating a useful README.md under native file policy. Creates parents as needed and never overwrites a README.',
    parameters: { path }, output,
    async execute(args, exec) { return adapter.run('initializeDirectory', args, exec) },
  })))
}
