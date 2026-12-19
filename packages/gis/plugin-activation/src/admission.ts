/** Session-specific admission and route checks for registered GIS tools. */
import { channel } from 'node:diagnostics_channel'
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import { ActivationError } from './contract.ts'

/** Agent identity and scoped Cordis context required for tool admission. */
export interface AdmissionAgent {
  readonly ctx: Context
  readonly session: Session
}

const phaseTiming = channel('dsh.gis.coldstart')

interface RegisteredTool {
  name: string
  execute(args: unknown, execution: unknown): Promise<unknown>
}

interface RouteAdmission {
  revision(sessionId: string, name: string): number | null | undefined
}

interface AdmissionTools {
  executable(name: string, agent?: AdmissionAgent, toolSet?: object): RegisteredTool | undefined
  get(name: string, scope: AdmissionAgent): RegisteredTool | undefined
  register(definition: RegisteredTool, options: {
    when(step: { agent: AdmissionAgent }): boolean
  }): () => void
}

function routeOf(ctx: Context, agent: AdmissionAgent, name: string) {
  return () => (ctx.get('gisRoutePolicy') as RouteAdmission | undefined)?.revision(agent.session.id, name)
}

/** Bind workflow admission to the current registration, Session and route revision.
 * @param ctx - Activation service context.
 * @param agent - Live Agent.
 * @param name - Exact tool name.
 * @param toolSet - Current resolved step.
 * @param shadows - Confirmed activation wrappers keyed by definition.
 * @returns Live admission check or undefined if the route or registration is unavailable.
 */
export function admittedTool(ctx: Context, agent: AdmissionAgent, name: string, toolSet: object,
  shadows: WeakMap<object, object>): (() => boolean) | undefined {
  const tools: AdmissionTools | undefined = ctx.get('tools')
  const definition = tools?.executable(name, agent, toolSet)
  if (!tools || !definition) return
  const route = routeOf(ctx, agent, name)
  const revision = route()
  const original = tools.executable(name)
  if (revision === null || (original && original !== definition && shadows.get(definition) !== original)) return
  return () => ctx.sessions.get(agent.session.id) === agent.session && route() === revision &&
    tools.executable(name) === original && tools.executable(name, agent, toolSet) === definition
}

/** Controls a single Agent's admission without mutating the Profile. */
export interface SessionToolAdmission {
  /** @param signal - cancellation checked before replacing the admission.
   * @returns Whether the tool was admitted. */
  confirm(signal: AbortSignal): boolean
  /** Revoke admission and invalidate requests prepared under the prior confirmation. */
  revoke(): void
  /** Restore inherited behavior and retire this handle. */
  restore(): void
}

/** @param ctx - active Profile context.
 * @param agent - Agent in the current Profile.
 * @param name - unconditional, inherited tool registered by a loaded plugin.
 * @param shadows - Service-owned wrapper associations. Standalone callers get a private map for this admission.
 * @returns An initially revoked Agent-local control. */
export function gateTool(ctx: Context, agent: AdmissionAgent, name: string,
  shadows: WeakMap<object, object> = new WeakMap()): SessionToolAdmission {
  const global: AdmissionTools | undefined = ctx.get('tools')
  const original = global?.executable(name)
  if (!global || !original || global.get(name, agent) !== original || ctx.sessions.get(agent.session.id) !== agent.session) {
    throw new ActivationError('UNSUPPORTED_TOOL')
  }

  const definition = original
  const tools: AdmissionTools | undefined = agent.ctx.get('tools', false)
  if (!tools) throw new ActivationError('UNSUPPORTED_TOOL')
  const scopeTools = tools
  const profileTools = global
  let dispose: (() => void) | undefined
  let retired = false
  const routeRevision = routeOf(ctx, agent, name)
  function install(admitted: boolean): void {
    dispose?.()
    const revision = routeRevision()
    async function timedFirstCall(...args: Parameters<typeof definition.execute>) {
      const started = performance.now()
      try {
        return await definition.execute(...args)
      } finally {
        phaseTiming.publish({ phase: 'first_call', tool: name, durationMs: performance.now() - started })
      }
    }
    let first = true
    const shadow = {
      ...definition,
      execute: (...args: Parameters<typeof definition.execute>) => {
        if (!admitted || retired || revision === null || routeRevision() !== revision ||
          scopeTools.get(name, agent) !== shadow || profileTools.executable(name) !== original) {
          throw new ActivationError('STALE_ADMISSION')
        }
        const observe = first && phaseTiming.hasSubscribers
        first = false
        if (!observe) return definition.execute(...args)
        return timedFirstCall(...args)
      },
    }
    if (admitted) shadows.set(shadow, definition)
    dispose = scopeTools.register(shadow, { when: step =>
      admitted && !retired && revision !== null && routeRevision() === revision &&
      step.agent === agent && profileTools.executable(name) === original })
  }

  install(false)
  const release = ctx.effect(() => () => {
    retired = true
    dispose?.()
    dispose = undefined
  }, 'restore inherited tool on GIS activation unload')
  return {
    confirm(signal) {
      if (signal.aborted || retired || routeRevision() === null || profileTools.executable(name) !== original) return false
      const started = phaseTiming.hasSubscribers ? performance.now() : undefined
      install(true)
      if (started !== undefined) phaseTiming.publish({ phase: 'activation', tool: name, durationMs: performance.now() - started })
      return true
    },
    revoke() {
      if (!retired) install(false)
    },
    restore() {
      void release()
    },
  }
}
