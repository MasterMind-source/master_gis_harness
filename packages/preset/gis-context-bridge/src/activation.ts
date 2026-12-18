/** Agent-local thematic exposure. Only a fresh native admission can execute a staged tool. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'

/**
 * Check the active route policy for an agent.
 * @param ctx - Live host services.
 * @param agent - Request owner.
 * @param name - Tool name.
 * @returns Whether the current route policy permits this registration.
 */
export function routeAllowed(ctx: Context, agent: Agent, name: string): boolean {
  const policy = ctx.get('gisRoutePolicy') as { revision(sessionId: string, name: string): number | null | undefined } | undefined
  return policy?.revision(agent.session.id, name) !== null
}

/**
 * Register the control for selecting thematic tools on the next step.
 * @param ctx - Profile host.
 * @param names - Thematic tools declared by enabled packs.
 */
export function installActivation(ctx: Context, names: readonly string[]): void {
  if (!names.length) return
  const deferred = [...new Set(names)].sort()
  const reset = (agent: Agent) => { ctx.tools.stage(agent, deferred, []) }
  ctx.on('agent/created', ({ agent }) => { reset(agent) })
  ctx.effect(() => {
    ctx.agents.list().forEach(reset)
    return () => { ctx.agents.list().forEach(reset) }
  }, 'revoke thematic tools on GIS profile change')
  ctx.effect(() => ctx.tools.guard(({ agent, name, toolSet }) => {
    if (agent && !routeAllowed(ctx, agent, name)) return 'GIS route no longer authorized.'
    if (!deferred.includes(name)) return
    if (!agent || !toolSet || ctx.agents.get(agent.id) !== agent
      || toolSet.exposure?.(name) !== 'activated' || !ctx.tools.executable(name, agent, toolSet)) {
      return 'GIS thematic tool unavailable. Check the current selection.'
    }
  }))
  const control = defineTool({
    name: 'gis_set_active_tools',
    description: 'Replace the active thematic GIS tools for the next step. Use exact deferred tool names. An empty list revokes all.',
    parameters: { names: { type: 'array', items: { type: 'string' }, required: true, description: 'Complete desired selection.' } },
    output: { schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute(args, { agent, toolSet, signal }) {
      signal.throwIfAborted()
      if (!agent || !toolSet || ctx.agents.get(agent.id) !== agent || args.names.length > deferred.length
        || args.names.some(name => !deferred.includes(name) || !routeAllowed(ctx, agent, name)
          || !toolSet.registration?.(name))) return Promise.resolve({ status: 'UNAVAILABLE' })
      const active = [...new Set(args.names)].sort()
      ctx.tools.stage(agent, deferred, active)
      return Promise.resolve({ status: 'STAGED', active })
    },
  })
  ctx.effect(() => ctx.tools.register(control))
}
