/** Profile-owned selection of Agent-local thematic tools for subsequent steps. */
import { constants } from 'node:fs'
import { open as openFile } from 'node:fs/promises'
import type { Context, Plugin } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GisAgentActivationSnapshot, GisAgentMount } from '@deepseek-ai/dsh-gis-plugin-activation'
import { gisCatalogEntries, getGisCatalogEntry, type GisCatalogEntry } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { defineTool, type ResolvedToolSet } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'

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

type ToolRefusal = {
  name: string
  reason: 'UNKNOWN_TOOL_NAME' | 'NOT_DEFERRED_IN_PROFILE' | 'ROUTE_DENIED' | 'UNAVAILABLE'
}

const guidance = 'Check exact tool names and current availability with gis_discover_capabilities. Retry only after correcting the full list or after availability changes.'
const spatialCsvGuidance = 'To join a CSV to existing GeoJSON or GeoPackage geometry, use schema-clean directly '
  + 'with dataset.schema_validate and dataset.attributes.clean.'

function unavailable(unavailableTools: ToolRefusal[] = [], suggestedPacks: string[] = [], nextAction = guidance) {
  return { status: 'UNAVAILABLE' as const, unavailableTools, suggestedPacks, guidance: nextAction }
}

const libraryIndex = z.object({ schemaVersion: z.literal(1), domains: z.array(z.object({
  id: z.string(), source: z.literal('lib'), tools: z.array(z.string()), packId: z.string().regex(/^gis-pack-[a-z0-9-]{1,80}$/u),
})) })
const libraryIndexLimit = 1024 * 1024
const libraryIndexUrl = new URL(import.meta.url.endsWith('/activation.ts')
  ? '../../../../lib/index.json' : './official-library/index.json', import.meta.url)

async function readPackSuggestions(owners: ReadonlySet<GisCatalogEntry>, signal: AbortSignal) {
  if (!owners.size) return []
  try {
    await using file = await openFile(libraryIndexUrl, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const before = await file.stat()
    signal.throwIfAborted()
    if (!before.isFile() || before.size <= 0 || before.size > libraryIndexLimit) return []
    const bytes = Buffer.alloc(before.size + 1)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    const after = await file.stat()
    signal.throwIfAborted()
    if (bytesRead !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs
      || after.ctimeMs !== before.ctimeMs) return []
    const index = libraryIndex.safeParse(JSON.parse(bytes.subarray(0, bytesRead).toString('utf8')))
    if (!index.success) return []
    const packs = new Set<string>()
    for (const owner of owners) {
      const [row, duplicate] = index.data.domains.filter(row => row.id === owner.id)
      if (row && !duplicate && row.tools.length === owner.tools.length && owner.tools.every(name => row.tools.includes(name))) {
        packs.add(row.packId)
      }
    }
    return [...packs].sort()
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof SyntaxError || (error instanceof Error && 'code' in error)) return []
    throw error
  }
}

/**
 * Register thematic selection, execution checks and the lifetime of each Agent's mount.
 * Tool refusals preserve the complete selection when validation or preparation fails.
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
  const catalogOwners = new Map(gisCatalogEntries.flatMap(entry => entry.tools.map(tool => [tool, entry] as const)))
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
    description: 'Replace the thematic selection for the next step. After reopening a Session, reselect deferred tools before calling them. '
      + 'Use exact names. Select presets before the first turn of a new session. Switch packs in Launcher and restart. Immediate GIS tools stay active. Only [] explicitly clears all thematic tools. '
      + spatialCsvGuidance,
    parameters: { names: { type: 'array', items: { type: 'string' }, required: true, description: 'Complete desired selection.' } },
    output: { schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, { agent, toolSet, signal }) {
      signal.throwIfAborted()
      if (closing || !agent || !toolSet || ctx.agents.get(agent.id) !== agent
        || !ctx.tools.executable('gis_set_active_tools', agent, toolSet)) return unavailable()
      const mount = mounts.get(agent)
      if (!mount) return unavailable()
      if (args.names.length > catalogOwners.size) {
        return unavailable([], [], `Send at most ${catalogOwners.size} exact GIS tool names. ${guidance}`)
      }
      const requested = [...new Set(args.names)].sort()
      const selection = requested.filter(name => selectable.has(name))
      const alreadyActive: string[] = []
      const immediate = (name: string) => {
        const entry = catalogOwners.get(name)
        return entry && toolSet.exposure?.(name) === 'immediate' && ctx.tools.executable(name, agent, toolSet)
          && !config.isRevoked?.(agent, entry)
          && (!entry.requiresSeparateAuthorization || config.hasSeparateAuthorization?.(agent, entry) === true)
      }
      const refusals: ToolRefusal[] = []
      const packOwners = new Set<GisCatalogEntry>()
      for (const name of requested) {
        if (!routeAllowed(ctx, agent, name)) {
          refusals.push({ name, reason: 'ROUTE_DENIED' })
        } else if (!selectable.has(name)) {
          if (immediate(name)) {
            alreadyActive.push(name)
            continue
          }
          const owner = catalogOwners.get(name)
          const known = owner || ctx.tools.get(name, agent)
          refusals.push({ name, reason: known ? 'NOT_DEFERRED_IN_PROFILE' : 'UNKNOWN_TOOL_NAME' })
          if (owner?.source === 'lib' && !owner.requiresSeparateAuthorization) packOwners.add(owner)
        }
      }
      if (refusals.length) {
        const nextAction = refusals.some(refusal => refusal.name === 'gis_io_convert.batch')
          ? spatialCsvGuidance + ' ' + guidance : guidance
        return unavailable(refusals, await readPackSuggestions(packOwners, signal), nextAction)
      }
      try {
        if (selection.length) {
          const active = await mount.stage(selection, signal, () => {
            for (const name of requested) {
              if (!routeAllowed(ctx, agent, name)) refusals.push({ name, reason: 'ROUTE_DENIED' })
              else if (!selectable.has(name) && !immediate(name)) refusals.push({ name, reason: 'UNAVAILABLE' })
            }
            return !refusals.length
          })
          return { status: 'STAGED', active: [...active], ...(alreadyActive.length && { alreadyActive }) }
        }
        if (alreadyActive.length) return { status: 'STAGED', active: [...readSnapshot(agent, toolSet)?.admitted ?? []], alreadyActive }
        await ctx.serial('gis/revoke-thematic-tools', { agent })
        return { status: 'STAGED', active: [] }
      } catch (error) {
        signal.throwIfAborted()
        ctx.logger.warn('Could not change the GIS thematic tool selection.', error)
        if (refusals.length) return unavailable(refusals)
        return unavailable(selection.map(name => ({ name, reason: 'UNAVAILABLE' })))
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
