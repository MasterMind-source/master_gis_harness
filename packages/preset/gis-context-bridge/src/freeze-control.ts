/** Authenticated supervisor requests and admission for one GIS Host event loop. */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { basename } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { isMainThread } from 'node:worker_threads'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const refusal = 'GIS Host admission is frozen.'

/** Only the owning operation can release a frozen generation. Busy leaves admission open. */
export type FreezeStatus = 'frozen' | 'busy' | 'released' | 'rejected'

/** Create a gate for a single supervisor pipe. Invalid authentication receives no reply.
 * @param sessionToken - Private proxy grant for this child.
 * @param generation - UUID minted by the supervisor for this launch.
 * @param busy - Synchronous inspection of work already owned by Host services.
 * @returns Admission leases, a scoped task runner and the signed line handler.
 */
export function createFreezeControl(sessionToken: string, generation: string, busy: () => boolean): {
  acquire: () => Disposable
  run: <T>(task: () => Promise<T>) => Promise<T>
  receive: (line: string) => string | undefined
  readonly frozen: boolean
} {
  if (!uuid.test(generation) || !/^[A-Za-z0-9_-]{43}$/u.test(sessionToken)) throw new Error('Invalid Host control binding')
  let owner: string | undefined
  let sequence = 0
  let active = 0

  function acquire(): Disposable {
    if (owner !== undefined) throw new Error(refusal)
    active++
    let held = true
    return {
      [Symbol.dispose]() {
        if (held) active--
        held = false
      },
    }
  }

  async function run<T>(task: () => Promise<T>): Promise<T> {
    using _lease = acquire()
    return await task()
  }

  function decide(action: string, operation: string): FreezeStatus {
    if (action === 'unfreeze') {
      if (owner !== operation) return 'rejected'
      owner = undefined
      return 'released'
    }
    if (owner !== undefined) return owner === operation ? 'frozen' : 'rejected'
    // No yield between closing admission, inspecting existing work and rolling back a refusal.
    owner = operation
    let accepted = false
    try {
      if (active || busy()) return 'busy'
      accepted = true
      return 'frozen'
    } catch {
      return 'rejected'
    } finally {
      if (!accepted) owner = undefined
    }
  }

  function receive(line: string): string | undefined {
    if (line.length > 256) return
    const [prefix, serial, action, operation, target, tag, extra] = line.split(' ')
    if (prefix !== 'gis-admission-v1' || !serial || !/^[1-9]\d{0,15}$/u.test(serial)
      || (action !== 'freeze' && action !== 'unfreeze') || !operation || !uuid.test(operation)
      || !target || !uuid.test(target) || !tag || !/^[0-9a-f]{64}$/u.test(tag) || extra !== undefined) return
    const body = line.slice(0, line.lastIndexOf(' '))
    const expected = createHmac('sha256', sessionToken).update(body).digest()
    if (!timingSafeEqual(expected, Buffer.from(tag, 'hex'))) return
    let status: FreezeStatus = 'rejected'
    const counter = Number(serial)
    if (target === generation && Number.isSafeInteger(counter) && counter > sequence) {
      sequence = counter
      status = decide(action, operation)
    }
    const reply = `gis-admission-reply-v1 ${status}`
    const signature = createHmac('sha256', sessionToken).update(`${reply} ${body}`).digest('hex')
    return `${reply} ${signature}`
  }

  return { acquire, run, receive, get frozen() { return owner !== undefined } }
}

// RPC and tool dispatch both enter the same synchronous queue. The job remains
// registered from the idle wait through runner cleanup, including detached Sessions.
interface WorkflowDispatcher {
  jobs: ReadonlyMap<string, object>
  queue: (this: WorkflowDispatcher, ...args: unknown[]) => unknown
}

/** Attach the Host pipe and admission checks for the lifetime of the owning context.
 * @param ctx - Host scope with Agents and tools available.
 * @param sessionToken - This child's private proxy grant.
 * @param generation - Supervisor launch UUID.
 * @param input - Inherited supervisor pipe.
 * @param output - Host output shared with the ready notification.
 */
export function attachFreezeControl(ctx: Context, sessionToken: string, generation: string, input: Readable, output: Writable): void {
  const agents = ctx.get('agents')
  if (!agents || !ctx.get('tools')) throw new Error('Missing Host admission services')
  let jobs: WorkflowDispatcher['jobs'] | undefined
  const gate = createFreezeControl(sessionToken, generation, () => {
    const host = ctx.get('gisWorkflowDag') as WorkflowDispatcher | undefined
    const registry = ctx.get('agents')
    if (!registry || (host !== undefined && (!jobs || host.jobs !== jobs))) throw new Error('Host admission unavailable')
    return !!jobs?.size || registry.list().some(agent => agent.status === 'running')
  })

  ctx.inject(['gisWorkflowDag'], (scope) => {
    const host = scope.get('gisWorkflowDag') as WorkflowDispatcher
    if (!(host.jobs instanceof Map) || typeof host.queue !== 'function') throw new Error('Missing workflow admission')
    scope.effect(() => {
      const queue = host.queue
      const original = Object.getOwnPropertyDescriptor(host, 'queue')
      function guarded(this: WorkflowDispatcher, ...args: unknown[]) {
        using _lease = gate.acquire()
        return queue.apply(this, args)
      }
      Object.defineProperty(host, 'queue', { configurable: true, value: guarded })
      jobs = host.jobs
      return () => {
        jobs = undefined
        if (Object.getOwnPropertyDescriptor(host, 'queue')?.value !== guarded) return
        if (original) Object.defineProperty(host, 'queue', original)
        else Reflect.deleteProperty(host, 'queue')
      }
    })
  })

  // followup and steer both call send before the inbox splice. A wake can
  // also be latched behind maintenance while the Agent still reports idle.
  const restored = new Map<Agent, () => void>()
  function watch(agent: Agent) {
    if (restored.has(agent)) return
    const sender: { send: (this: Agent, ...args: Parameters<Agent['send']>) => void } = agent
    const send = sender.send
    const original = Object.getOwnPropertyDescriptor(agent, 'send')
    const maintenance = agent.runMaintenance.bind(agent)
    const originalMaintenance = Object.getOwnPropertyDescriptor(agent, 'runMaintenance')
    // Maintenance claims the Agent synchronously but leaves its public status idle.
    function guardedMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
      const lease = gate.acquire()
      try {
        return maintenance(task).finally(() => { lease[Symbol.dispose]() })
      } catch (error) {
        lease[Symbol.dispose]()
        throw error
      }
    }
    const guarded: Agent['send'] = (message, target, wakeup) => {
      if (!wakeup) {
        send.call(agent, message, target, false)
        return
      }
      const lease = gate.acquire()
      try {
        send.call(agent, message, target, true)
        const release = () => { lease[Symbol.dispose]() }
        void agent.whenIdle().then(release, release)
      } catch (error) {
        lease[Symbol.dispose]()
        throw error
      }
    }
    agent.send = guarded
    agent.runMaintenance = guardedMaintenance
    restored.set(agent, () => {
      restored.delete(agent)
      if (agent.runMaintenance === guardedMaintenance) {
        if (originalMaintenance) Object.defineProperty(agent, 'runMaintenance', originalMaintenance)
        else Reflect.deleteProperty(agent, 'runMaintenance')
      }
      if (agent.send !== guarded) return
      if (original) Object.defineProperty(agent, 'send', original)
      else Reflect.deleteProperty(agent, 'send')
    })
  }
  ctx.effect(() => () => { for (const restore of restored.values()) restore() })
  for (const agent of agents.list()) {
    watch(agent)
    // Work admitted before the pipe was attached also has to settle.
    const lease = gate.acquire()
    const release = () => { lease[Symbol.dispose]() }
    void agent.whenIdle().then(release, release)
  }
  ctx.on('agent/created', ({ agent }) => { watch(agent) }, { prepend: true })
  ctx.on('agent/disposed', ({ agent }) => { restored.get(agent)?.() })
  ctx.on('agent/pre-step', async (_, next) => gate.frozen ? { kind: 'reject' } : gate.run(next), { prepend: true })
  ctx.events.on('schedule/resolve-agent', (_id: string, next: () => Promise<Agent>) => gate.run(next), { prepend: true })

  // Pre-execute includes approval waits. The pipeline publishes the same execution
  // object on every terminal path, including cancellation and thrown tool bodies.
  const calls = new WeakMap<object, Disposable>()
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (gate.frozen) return { kind: 'deny', reason: refusal }
    const lease = gate.acquire()
    calls.set(exec, lease)
    try {
      return await next()
    } catch (error) {
      lease[Symbol.dispose]()
      throw error
    }
  }, { prepend: true })
  ctx.inject(['tools'], (scope) => {
    scope.effect(() => scope.tools.guard(() => gate.frozen ? refusal : undefined))
  })
  // A policy can short-circuit pre-execute with an allow decision.
  ctx.on('tools/execute', (exec, next) => calls.has(exec) ? next() : gate.run(next), { prepend: true })
  ctx.on('tools/result', (exec) => {
    calls.get(exec)?.[Symbol.dispose]()
    calls.delete(exec)
  })
  ctx.effect(() => {
    const lines = createInterface({ input, terminal: false })
    lines.on('line', (line) => {
      const reply = gate.receive(line)
      if (reply) output.write(reply + '\n')
    })
    return () => { lines.close() }
  })
}

/** Keep the gate across profile reloads until the Host root shuts down.
 * @param ctx - GIS profile context. Standalone profiles have no supervisor grant.
 */
export function installFreezeControl(ctx: Context): void {
  const { GIS_SESSION_TOKEN: token, GIS_DOCTOR_SNAPSHOT: snapshot } = process.env
  if (!isMainThread || !token || !snapshot || ctx.root.get('gisFreezeControlInstalled')) return
  // The supervisor names the private snapshot <launch UUID>.doctor.json.
  const generation = basename(snapshot, '.doctor.json')
  attachFreezeControl(ctx.root, token, generation, process.stdin, process.stdout)
  ctx.root.provide('gisFreezeControlInstalled', true)
}
