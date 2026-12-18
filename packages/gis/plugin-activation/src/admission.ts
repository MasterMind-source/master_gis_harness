/** Agent-owned admission of an unconditional tool already registered in the Profile. */
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import { ActivationError } from './contract.ts'

/** Agent identity and scoped Cordis context required for tool admission. */
export interface AdmissionAgent {
  readonly ctx: Context
  readonly session: Session
}

interface RegisteredTool {
  name: string
  execute(args: unknown, execution: unknown): Promise<unknown>
}

interface RouteAdmission {
  revision(sessionId: string, name: string): number | null | undefined
}

interface AdmissionTools {
  executable(name: string): RegisteredTool | undefined
  get(name: string, scope: AdmissionAgent): RegisteredTool | undefined
  register(definition: RegisteredTool, options: {
    when(step: { agent: AdmissionAgent }): boolean
  }): () => void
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
 * @returns An initially revoked Agent-local control. */
export function gateTool(ctx: Context, agent: AdmissionAgent, name: string): SessionToolAdmission {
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
  function routeRevision(): number | null | undefined {
    const policy = ctx.get('gisRoutePolicy') as RouteAdmission | undefined
    return policy?.revision(agent.session.id, name)
  }
  function install(admitted: boolean): void {
    dispose?.()
    const revision = routeRevision()
    const shadow = {
      ...definition,
      execute: (...args: Parameters<typeof definition.execute>) => {
        if (!admitted || retired || revision === null || routeRevision() !== revision ||
          scopeTools.get(name, agent) !== shadow || profileTools.executable(name) !== original) {
          throw new ActivationError('STALE_ADMISSION')
        }
        return definition.execute(...args)
      },
    }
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
      install(true)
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
