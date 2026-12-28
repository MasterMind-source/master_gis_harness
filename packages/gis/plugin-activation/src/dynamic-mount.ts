/** One Agent owns its dependency graph, step grants and outstanding GIS tool calls. */
import type { Plugin } from '@deepseek-ai/cordis'
import type { GisCatalogEntry } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import type { ResolvedToolSet, ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { AdmissionAgent } from './admission.ts'
import { ActivationError, type Row } from './contract.ts'
import { FIBER_ACTIVE, preparePlugin, type GisIsolatedService } from './dynamic-plugin.ts'
import { planAgentTools } from './planner.ts'

/** Profile-owned inputs. Only catalog module specifiers reach the loader. */
export interface GisAgentMountOptions {
  /** Complete pool controlled by this Agent's next-step selection. */
  readonly deferred: readonly string[]
  /**
   * @param moduleSpecifier - Exact catalog export, including any subpath.
   * @param entry - Entry whose deployment settings the trusted profile supplies.
   * @returns The Cordis plugin and its optional deployment config.
   */
  load(moduleSpecifier: string, entry: GisCatalogEntry): Promise<{ plugin: Plugin; config?: unknown }>
  /** @param entry - Target or dependency, including core entries.
   * @returns Whether current policy forbids execution. */
  isRevoked(entry: GisCatalogEntry): boolean
  /** @param entry - Entry requiring a separate development grant.
   * @returns Whether the grant is live. Omission denies all such entries. */
  hasSeparateAuthorization?(entry: GisCatalogEntry): boolean
}

/** Live, read-only view of an Agent's thematic selection and execution grants. */
export interface GisAgentActivationSnapshot {
  /** Desired tools during preparation, otherwise the last committed selection. */
  readonly requested: readonly string[]
  /** Deferred tools with a live registration owned by this mount, including dependency tools and tools draining. */
  readonly mounted: readonly string[]
  /** Tools still executable with the observed step's existing grant. */
  readonly admitted: readonly string[]
  /** Host selection intent for Content Center. The model selector stages tools for a subsequent step. */
  readonly effectTiming: 'next-turn'
}

/** Exclusive Agent-local owner. The profile stays unchanged. */
export interface GisAgentMount {
  /**
   * Replace the complete selection after every required registration is ready.
   * Failed preparation preserves the previous selection. Concurrent replacements reject.
   * @param names - Exact deferred tool names. An empty selection revokes immediately.
   * @param signal - Optional cancellation before commit.
   * @param canCommit - Optional synchronous policy check after preparation. A refusal rolls back the whole replacement.
   * @returns Sorted names staged for subsequent steps.
   */
  stage(names: readonly string[], signal?: AbortSignal, canCommit?: () => boolean): Promise<readonly string[]>
  /**
   * Check the step grant, current registration and live permissions.
   * @param name - Requested tool.
   * @param toolSet - Calling step's resolved tools.
   * @returns Whether the calling step still owns an executable grant.
   */
  admits(name: string, toolSet: ResolvedToolSet): boolean
  /**
   * @param toolSet - Existing step grant. Omit to observe selection and mounts with no admission.
   * @returns Immutable observation without preparing or modifying any tool grants.
   */
  snapshot(toolSet?: ResolvedToolSet): GisAgentActivationSnapshot
  /**
   * @param name - Isolated service requested by the trusted Host.
   * @returns The selected plugin's service while its tool and dependencies remain admitted.
   */
  serviceFor(name: GisIsolatedService): object | undefined
  /** Reject new calls and cancel pending selection immediately. @returns Completion of ordered cleanup. */
  revoke(): Promise<void>
  /** Permanently close admission. @returns Shared completion of Agent teardown. */
  dispose(): Promise<void>
}

type Mounted = Awaited<ReturnType<typeof preparePlugin>>

async function release(mounts: Iterable<Mounted>) {
  await using stack = new AsyncDisposableStack()
  for (const mount of mounts) stack.use(mount.lifetime)
}

/**
 * Bind a controller to the existing Agent scope and adopt its host fiber for ordered teardown.
 * @param agent - Owning Agent.
 * @param rows - Host-approved profile graph.
 * @param options - Deferred selection, loader and authorization policy.
 * @param retired - Release the service's ownership record once teardown settles.
 * @returns The Agent's selection and admission controls.
 */
export function mountAgentTools(agent: AdmissionAgent, rows: ReadonlyMap<string, Row>,
  options: GisAgentMountOptions, retired: () => void): GisAgentMount {
  if (scopeOf(agent.ctx) !== agent) throw new ActivationError('UNSUPPORTED_SCOPE')
  const deferred = new Set(options.deferred)
  const host = agent.ctx.plugin(function gisAgentTools() {}).ctx.fiber
  const registry = host.ctx.get('tools')
  if (!registry) {
    void host.dispose()
    throw new ActivationError('HOST_UNAVAILABLE')
  }
  const tools = registry
  let selected = new Map<string, GisCatalogEntry[]>()
  let mounted = new Map<string, Mounted>()
  const published = new Map<string, ToolDefinition>()
  const calls = new Set<Promise<unknown>>()
  let pending: { names: readonly string[]; completion: Promise<readonly string[]> } | undefined
  let draining: Promise<void> | undefined
  let closed: Promise<void> | undefined

  function allowed(entry: GisCatalogEntry) {
    return !options.isRevoked(entry) && (!entry.requiresSeparateAuthorization || options.hasSeparateAuthorization?.(entry) === true)
  }

  function ready(entry: GisCatalogEntry, mounts: ReadonlyMap<string, Mounted>) {
    if (entry.source === 'core') return true
    const mount = mounts.get(entry.id)
    return mount?.child.state === FIBER_ACTIVE && entry.tools.every((name) => {
      const live = mount.registrations.get(name)?.live
      return live !== undefined && tools.get(name, agent) === live
    })
  }

  function current(name: string) {
    return agent.ctx.fiber.uid !== null && selected.get(name)?.every(entry => allowed(entry) && ready(entry, mounted)) === true
  }

  function admits(name: string, step: ResolvedToolSet) {
    return current(name) && step.exposure?.(name) === 'activated' && !!tools.executable(name, agent, step)
  }

  function publish(mount: Mounted) {
    for (const [name, record] of mount.registrations) {
      if (tools.get(name, agent)) throw new ActivationError('INVALID_MAPPING')
      const wrapped: ToolDefinition = {
        ...record.definition,
        async execute(args, exec) {
          if (exec.agent !== agent || !exec.toolSet || !admits(name, exec.toolSet) ||
            tools.executable(name, agent, exec.toolSet) !== wrapped) throw new ActivationError('STALE_ADMISSION')
          // Reserve the call before plugin code can synchronously trigger teardown.
          const call = Promise.resolve().then(() => record.definition.execute(args, exec))
          calls.add(call)
          try { return await call } finally { calls.delete(call) }
        },
      }
      record.live = wrapped
      const unregister = tools.register(wrapped, {
        when: step => step.agent === agent && current(name) && (record.options.when?.(step) ?? true),
      })
      published.set(name, wrapped)
      record.remove = () => {
        unregister()
        published.delete(name)
      }
      mount.lifetime.defer(record.remove)
    }
  }

  async function replace(names: string[], signal?: AbortSignal, canCommit?: () => boolean) {
    const plan = planAgentTools(rows, names)
    const entries = new Set([...plan.values()].flat())
    const next = new Map<string, Mounted>()
    const added: Mounted[] = []
    function check() {
      signal?.throwIfAborted()
      if (draining || closed || agent.ctx.fiber.uid === null) throw new ActivationError('CANCELLED')
      for (const entry of entries) if (!allowed(entry)) throw new ActivationError('STALE_ADMISSION')
    }
    try {
      await host.await()
      check()
      for (const entry of entries) {
        if (entry.source === 'core') continue
        let mount = mounted.get(entry.id)
        if (!mount) {
          if (entry.tools.some(name => tools.get(name, agent))) throw new ActivationError('INVALID_MAPPING')
          const loaded = await options.load(entry.moduleSpecifier, entry)
          check()
          mount = await preparePlugin(host.ctx, entry, loaded)
          added.push(mount)
          check()
        }
        next.set(entry.id, mount)
      }
      for (const mount of added) publish(mount)
      check()
      if ([...entries].some(entry => !ready(entry, next)) || names.some(name => !tools.get(name, agent))) {
        throw new ActivationError('NOT_READY')
      }
      if (canCommit && !canCommit()) throw new ActivationError('STALE_ADMISSION')
      tools.stage(agent, [...deferred], names)
    } catch (error) {
      await release(added)
      throw error
    }
    const removed = [...mounted].filter(([id]) => !next.has(id)).map(([, mount]) => mount)
    selected = plan
    mounted = next
    if (removed.length) {
      await Promise.allSettled(calls)
      await release(removed)
    }
    return names
  }

  function revoke(): Promise<void> {
    if (closed) return closed
    if (draining) return draining
    selected.clear()
    tools.stage(agent, [...deferred], [])
    draining = Promise.resolve().then(async () => {
      await Promise.allSettled([pending?.completion, ...calls])
      await release(mounted.values())
      mounted.clear()
    }).finally(() => { draining = undefined })
    return draining
  }

  function dispose() {
    return closed ??= revoke().then(async () => {
      await host.dispose()
      retired()
    })
  }

  // Cordis collects these two disposers into one effect and runs them in reverse.
  agent.ctx.effect(function* () {
    yield host.dispose
    yield dispose
  }, 'GIS Agent tool lifetime')
  tools.stage(agent, [...deferred], [])
  return {
    async stage(names, signal, canCommit) {
      signal?.throwIfAborted()
      if (closed) throw new ActivationError('CANCELLED')
      if (!names.length) {
        await revoke()
        return []
      }
      if (pending || draining) throw new ActivationError('PROFILE_BUSY')
      if (names.some(name => !deferred.has(name))) throw new ActivationError('UNSUPPORTED_TOOL')
      const requested = [...new Set(names)].sort()
      pending = { names: requested, completion: replace(requested, signal, canCommit) }
      try { return await pending.completion } finally { pending = undefined }
    },
    snapshot(toolSet) {
      const committed = [...selected.keys()].sort()
      const requested = draining ? [] : pending?.names ?? committed
      const live = [...published].filter(([name, definition]) => deferred.has(name) && tools.get(name, agent) === definition)
        .map(([name]) => name).sort()
      return Object.freeze({
        requested: Object.freeze([...requested]), mounted: Object.freeze(live),
        admitted: Object.freeze(toolSet ? committed.filter(name => admits(name, toolSet)) : []),
        effectTiming: 'next-turn',
      })
    },
    serviceFor(name) {
      for (const mount of mounted.values()) {
        if (mount.service !== name) continue
        for (const tool of mount.registrations.keys()) {
          if (current(tool)) return mount.child.ctx.get(name) as object | undefined
        }
        return
      }
      return
    },
    admits, revoke, dispose,
  }
}
