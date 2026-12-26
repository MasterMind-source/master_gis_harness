/** Profile-owned selection of Agent-local thematic tools for subsequent steps. */
import type { Context, Plugin } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GisAgentActivationSnapshot, GisAgentMount } from '@deepseek-ai/dsh-gis-plugin-activation'
import { getGisCatalogEntry, type GisCatalogEntry } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { defineTool, type ResolvedToolSet } from '@deepseek-ai/dsh-tools'

/** Trusted deployment inputs for thematic modules and live grants. */
export interface ThematicActivationConfig {
  /** Plugin configuration by canonical catalog ID. */
  pluginConfigs?: Readonly<Record<string, unknown>>
  /**
   * Optional resolver for an approved export. The profile Loader supplies the default.
   * @param moduleSpecifier - Exact catalog export, including its subpath.
   * @param entry - Verified library entry.
   * @returns Plugin to mount in the requesting Agent's scope.
   */
  resolvePlugin?: (moduleSpecifier: string, entry: GisCatalogEntry) => Promise<Plugin>
  /**
   * Check live revocation policy for the selected tool and its dependencies.
   * @param agent - Owner of the selection.
   * @param entry - Target entry or dependency.
   * @returns Whether live policy denies the entry.
   */
  isRevoked?: (agent: Agent, entry: GisCatalogEntry) => boolean
  /**
   * Check the Agent's separate development grant for a restricted entry.
   * @param agent - Owner of the selection.
   * @param entry - Entry that requires independent development authorization.
   * @returns Whether the entry has a live grant. Omission denies the entry.
   */
  hasSeparateAuthorization?: (agent: Agent, entry: GisCatalogEntry) => boolean
}

/** Host observation of one Agent's thematic tools under the bridge's live route policy. */
export interface GisThematicActivation {
  /**
   * Read the selection and grants under the current route policy.
   * @param agent - Live Agent selected by the Host.
   * @param toolSet - An existing step grant. Omit to use the Agent's most recent assembled step, if available.
   * @returns Read-only activation state, or undefined without a live thematic mount.
   */
  readSnapshot(agent: Agent, toolSet?: ResolvedToolSet): GisAgentActivationSnapshot | undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Available while thematic tool selection is installed. */
    gisThematicActivation: GisThematicActivation
  }
  interface Events {
    /**
     * Revoke an Agent's thematic tools when the selection is cleared or the Host withdraws access.
     * @mode serial
     * @param payload - The Agent whose selection to revoke and whose calls to drain.
     */
    'gis/revoke-thematic-tools'(payload: { agent: Agent }): undefined | Promise<undefined>
  }
}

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
 * Register thematic selection, execution checks and the lifetime of each Agent's mount.
 * @param ctx - Profile host.
 * @param names - Thematic tools declared by enabled packs.
 * @param config - Trusted deployment settings and live authorization checks.
 * @returns Reader for the step's currently authorized thematic tools.
 */
export function installActivation(ctx: Context, names: readonly string[], config: ThematicActivationConfig = {}):
(agent: Agent, toolSet: ResolvedToolSet) => string[] {
  if (!names.length) return () => []
  const deferred = [...new Set(names)].sort()
  const selectable = new Set(deferred)
  const mounts = new Map<Agent, GisAgentMount>()
  const admissions = new WeakMap<Agent, ResolvedToolSet>()
  let closing = false
  function open(agent: Agent) {
    if (closing || mounts.has(agent)) return
    const mount = ctx.gisPluginActivation.createAgentMount(agent, {
      deferred,
      async load(moduleSpecifier, entry) {
        const catalogEntry = getGisCatalogEntry(entry.id)
        if (entry.source !== 'lib' || catalogEntry?.source !== 'lib' || catalogEntry.moduleSpecifier !== moduleSpecifier) {
          throw new Error('GIS thematic module is outside the verified library catalog.')
        }
        const plugin = config.resolvePlugin
          ? await config.resolvePlugin(moduleSpecifier, catalogEntry)
          : ctx.loader.unwrapExports(await (ctx.fiber.entry?.parent.tree ?? ctx.loader).import(moduleSpecifier)) as Plugin
        const settings = config.pluginConfigs
        return { plugin, config: settings && Object.hasOwn(settings, entry.id) ? settings[entry.id] : undefined }
      },
      isRevoked: entry => config.isRevoked?.(agent, entry) === true,
      hasSeparateAuthorization: entry => config.hasSeparateAuthorization?.(agent, entry) === true,
    })
    mounts.set(agent, mount)
  }
  async function close(agent: Agent) {
    try {
      await mounts.get(agent)?.dispose()
    } finally {
      admissions.delete(agent)
      mounts.delete(agent)
    }
  }
  ctx.on('agent/created', ({ agent }) => { open(agent) })
  ctx.on('agent/disposed', ({ agent }) => {
    void close(agent).catch((error: unknown) => {
      ctx.logger.warn(`Could not release GIS thematic tools for disposed Agent ${agent.id}.`, error)
    })
  })
  ctx.on('gis/revoke-thematic-tools', async ({ agent }) => {
    await mounts.get(agent)?.revoke()
    return undefined
  })
  ctx.on('system-prompt/assemble', (_assembly, { agent, toolSet }, next) => {
    if (agent && toolSet && mounts.has(agent)) admissions.set(agent, toolSet)
    return next()
  })
  const readSnapshot: GisThematicActivation['readSnapshot'] = (agent, toolSet = admissions.get(agent)) => {
    if (closing || !mounts.has(agent) || ctx.agents.get(agent.id) !== agent) return
    const snapshot = ctx.gisPluginActivation.readAgentActivation(agent, toolSet)
    if (snapshot) return Object.freeze({ ...snapshot,
      admitted: Object.freeze(snapshot.admitted.filter(name => routeAllowed(ctx, agent, name))),
    })
  }
  const control = defineTool({
    name: 'gis_set_active_tools',
    description: 'Replace the active thematic GIS tools for the next step. Use exact deferred tool names. An empty list revokes all.',
    parameters: { names: { type: 'array', items: { type: 'string' }, required: true, description: 'Complete desired selection.' } },
    output: { schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, { agent, toolSet, signal }) {
      signal.throwIfAborted()
      if (closing || !agent || !toolSet || ctx.agents.get(agent.id) !== agent
        || !ctx.tools.executable('gis_set_active_tools', agent, toolSet) || args.names.length > deferred.length
        || args.names.some(name => !selectable.has(name) || !routeAllowed(ctx, agent, name))) return { status: 'UNAVAILABLE' }
      const mount = mounts.get(agent)
      if (!mount) return { status: 'UNAVAILABLE' }
      try {
        if (args.names.length) return { status: 'STAGED', active: [...await mount.stage(args.names, signal)] }
        await ctx.serial('gis/revoke-thematic-tools', { agent })
        return { status: 'STAGED', active: [] }
      } catch (error) {
        signal.throwIfAborted()
        ctx.logger.warn('Could not change the GIS thematic tool selection.', error)
        return { status: 'UNAVAILABLE' }
      }
    },
  })
  ctx.effect(function* () {
    yield ctx.tools.guard(({ agent, name, toolSet }) => {
      if (agent && !routeAllowed(ctx, agent, name)) return 'GIS route no longer authorized.'
      if (!selectable.has(name)) return
      if (closing || !agent || !toolSet || ctx.agents.get(agent.id) !== agent
        || toolSet.exposure?.(name) !== 'activated' || !mounts.get(agent)?.admits(name, toolSet)) {
        return 'GIS thematic tool unavailable. Check the current selection.'
      }
    })
    yield ctx.tools.register(control)
    yield ctx.provide('gisThematicActivation', { readSnapshot } satisfies GisThematicActivation)
    yield async () => {
      closing = true
      const results = await Promise.allSettled([...mounts.keys()].map(close))
      const failures = results.filter(result => result.status === 'rejected').map((result): unknown => result.reason)
      if (failures.length) throw new AggregateError(failures, 'Could not release the GIS thematic tool mounts.')
    }
    ctx.agents.list().forEach(open)
  }, 'GIS thematic tool selection')
  return (agent, toolSet) => [...readSnapshot(agent, toolSet)?.admitted ?? []]
}
