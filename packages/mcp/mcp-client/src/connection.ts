/**
 * Connection supervisor: owns the MCP client/transport generations for one
 * plugin instance, keeps the harness tool registry in sync with the live
 * generation, and — when the connection drops — restarts the configured
 * server with bounded exponential backoff.
 *
 * One outage shares one attempt budget (`maxAttempts` consecutive failed
 * attempts, delays doubling from `initialDelayMs` up to `maxDelayMs`). A
 * connection that stays up past the stability window closes the outage, so
 * the next disconnect starts a fresh budget while a crash-looping server —
 * even one whose connects briefly succeed — still exhausts the cap instead of
 * restarting forever. Exhaustion unregisters the server's tools and stops
 * automatic retries. A controlled reconnect starts a fresh attempt budget.
 *
 * @module
 */

import { Client, type Transport } from '@modelcontextprotocol/client'
import type { Context } from '@deepseek-ai/cordis'
import { assertNever, type JsonValue } from '@deepseek-ai/dsh-util-values'
import { McpConnectorError, type McpConnectorAction, type McpConnectorErrorCode, type McpConnectorState,
  type McpConnectorStatus, type ServerContext } from './server-context.ts'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { createTransport } from './transport.ts'
import { syncTools } from './tools.ts'
import type { ToolBridgeOptions, ToolDisposers } from './tools.ts'
import type { Config, McpMountPolicy } from './index.ts'

/** Automatic reconnect policy for one MCP server connection. */
export interface ReconnectConfig {
  /** Reconnect automatically after a lost connection (default true). */
  enabled?: boolean
  /** First reconnect delay in milliseconds; doubles per consecutive failed attempt (default 500). */
  initialDelayMs?: number
  /** Backoff ceiling in milliseconds; also the uptime after which the attempt budget resets (default 30000). */
  maxDelayMs?: number
  /** Consecutive failed attempts per outage before giving up for good (default 10). */
  maxAttempts?: number
}

/** Defaults shared by the Config schema and {@link resolveReconnectPolicy}. */
export const RECONNECT_DEFAULTS: Required<ReconnectConfig> = Object.freeze({
  enabled: true,
  initialDelayMs: 500,
  maxDelayMs: 30_000,
  maxAttempts: 10,
})

/** Default UTF-8 byte limit for attributed server instructions. */
export const DEFAULT_MAX_INSTRUCTION_BYTES = 32_768

// The SDK's stdio transport owns two two-second termination grace periods.
// Keep one additional second for the process-close event that proves the old
// generation is gone; timing out fails closed instead of overlapping children.
const GENERATION_CLOSE_TIMEOUT_MS = 5_000

/** Fully resolved reconnect policy captured at plugin load. */
export type ResolvedReconnectPolicy = Readonly<Required<ReconnectConfig>>

/**
 * The one explicit resolve step from raw reconnect config to the policy the
 * supervisor runs. Programmatic construction may bypass Schemastery
 * normalization, so every default and bound is re-judged here — misconfiguration
 * fails the plugin instance at load.
 *
 * @param config - Raw `reconnect` config; omission uses the defaults.
 * @param path - Diagnostic prefix naming the config location in thrown messages.
 * @returns The frozen resolved policy.
 */
export function resolveReconnectPolicy(config: ReconnectConfig | undefined, path: string): ResolvedReconnectPolicy {
  if (config !== undefined) {
    for (const key of Object.keys(config)) {
      if (!Object.hasOwn(RECONNECT_DEFAULTS, key)) throw new Error(`${path}.${key} is not a reconnect option`)
    }
  }
  const enabled = config?.enabled ?? RECONNECT_DEFAULTS.enabled
  const initialDelayMs = config?.initialDelayMs ?? RECONNECT_DEFAULTS.initialDelayMs
  const maxDelayMs = config?.maxDelayMs ?? RECONNECT_DEFAULTS.maxDelayMs
  const maxAttempts = config?.maxAttempts ?? RECONNECT_DEFAULTS.maxAttempts
  /* jscpd:ignore-start — domain-specific delay validation parallels llm retry-policy; not extractable */
  if (!Number.isFinite(initialDelayMs) || initialDelayMs <= 0 || initialDelayMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`${path}.initialDelayMs must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  if (!Number.isFinite(maxDelayMs) || maxDelayMs <= 0 || maxDelayMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`${path}.maxDelayMs must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  if (initialDelayMs > maxDelayMs) {
    throw new Error(`${path}.initialDelayMs must be less than or equal to maxDelayMs`)
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(`${path}.maxAttempts must be a positive integer`)
  }
  /* jscpd:ignore-end */
  return Object.freeze({ enabled, initialDelayMs, maxDelayMs, maxAttempts })
}

/** Result from the initial connection attempt, for startup-await semantics. */
export interface ConnectionOutcome {
  /** If the initial connection or tool sync failed, the error; otherwise absent. */
  error?: unknown
}

/** Handle for one plugin instance's supervised connection. */
export interface ConnectionHandle extends ServerContext {
  /**
   * Settles when the first connection attempt completes (success or failure).
   * The supervisor enters its reconnect loop regardless; the caller decides
   * whether a failed startup is fatal via `failOnStartupError`.
   */
  ready: Promise<ConnectionOutcome>
  /** @returns A detached status snapshot of this connector. */
  status(): McpConnectorStatus
  /**
   * Serialize an action behind the previous one, close admission, and drain before closing.
   * @param action - Requested lifecycle transition.
   * @returns The resulting status, or a fixed diagnostic if the transition fails closed.
   */
  setState(action: McpConnectorAction): Promise<McpConnectorStatus>
  /**
   * Stop reconnection, close the negotiating transport or live client, wait
   * for the in-flight attempt and queued tool syncs to quiesce, then
   * unregister every tool this server still owns.
   * @returns Whether transport closure was confirmed and the namespace can be reused.
   */
  dispose(): Promise<boolean>
}

/**
 * Start the supervised connection for one MCP server and keep it alive per
 * the reconnect policy.
 *
 * @param ctx - Cordis context providing the `tools` registry and logger.
 * @param config - Resolved plugin config selecting the transport and server identity.
 * @param policy - Resolved reconnect policy from {@link resolveReconnectPolicy}.
 * @param preRegistration - Optional pre-registration policy for this server.
 * @returns Handle with a `ready` promise for startup-await and a `dispose` for teardown.
 */
export function startConnection(
  ctx: Context, config: Config, policy: ResolvedReconnectPolicy, preRegistration?: McpMountPolicy,
): ConnectionHandle {
  const { serverName } = config
  const label = `mcp-client(${serverName})`
  const incompleteDisposalMessage = `${label}: transport closure could not be confirmed during disposal — server shutdown may be incomplete`
  const opts: ToolBridgeOptions = {
    registrationFailure: 'contain',
    serverName,
    toolCallTimeoutMs: config.toolCallTimeoutMs,
  }
  const strictSyncOpts: ToolBridgeOptions = { ...opts, registrationFailure: 'throw' }

  let disposed = false
  let state: McpConnectorState = 'connecting'
  let errorCode: McpConnectorErrorCode | null = null
  let generationNumber = 0
  let automaticPaused = false
  let blocked: 'MCP_DRAIN_TIMEOUT' | 'MCP_CLOSE_UNCONFIRMED' | undefined
  let retiring: Promise<void> | undefined
  const operations = new Set<Promise<unknown>>()
  const statusPolicy = Object.freeze({
    transport: config.transport,
    automaticReconnect: policy.enabled,
    inventory: preRegistration ? 'pinned' : 'server-advertised',
    resources: preRegistration ? 'allowlist' : 'server-advertised',
  } satisfies McpConnectorStatus['policy'])
  const maxInstructionBytes = config.maxInstructionBytes ?? DEFAULT_MAX_INSTRUCTION_BYTES
  let serverInstructions = ''
  /** Current generation: the connecting or connected client; undefined during backoff waits and after final failure. */
  let client: Client | undefined
  /** Transport-aware close operation paired with {@link client}. */
  let closeClient: (() => Promise<boolean>) | undefined
  /** Live tool registrations owned by this server; only {@link enqueueSync} and dispose swap it. */
  let disposers: ToolDisposers = new Map()
  let inventoryRevision = 0
  let approvedRevision: number | undefined

  function revokeInventory(): void {
    inventoryRevision += 1
    approvedRevision = undefined
    serverInstructions = ''
    preRegistration?.inventoryChanged?.(new Set(), null)
    for (const dispose of disposers.values()) dispose()
    disposers = new Map()
  }

  let reconnectTimer: NodeJS.Timeout | undefined
  /** Consecutive failed connection attempts within the current outage. */
  let failedAttempts = 0
  /** When the current generation finished connect + initial sync; undefined while down. */
  let connectedAt: number | undefined
  /** The real error from the first connection attempt, for startup-await diagnostics. */
  let firstAttemptError: unknown

  /** A generation may act only while it is the current one on a live plugin. */
  const isCurrent = (generation: Client): boolean => !disposed && blocked === undefined && client === generation
  const isDraining = (): boolean => state === 'draining'

  function runOperation<T>(generation: Client, invoke: () => Promise<T>): Promise<T> {
    const disconnected = (): Error => new Error(`${label}: server is disconnected`)
    if (!isCurrent(generation) || state !== 'connected') return Promise.reject(disconnected())
    const run = Promise.resolve().then(async () => {
      if (!isCurrent(generation)) throw disconnected()
      const result = await invoke()
      if (blocked !== undefined) throw new McpConnectorError(blocked)
      return result
    }).finally(() => { operations.delete(run) })
    operations.add(run)
    return run
  }

  /**
   * Serializes every syncTools call — initial syncs and notification re-syncs
   * across all generations — so two syncs can never interleave their
   * dispose-previous/register-next swap (which would double-dispose one
   * generation and leak another).
   */
  let syncChain: Promise<void> = Promise.resolve()
  function enqueueSync(generation: Client, syncOpts: ToolBridgeOptions = opts): Promise<void> {
    if (!isCurrent(generation) || state === 'draining') return Promise.resolve()
    if (preRegistration) revokeInventory()
    const revision = inventoryRevision
    const isLatest = (): boolean => isCurrent(generation) && revision === inventoryRevision
    const assertActive = (): void => {
      if (!isLatest() || approvedRevision !== revision) throw new Error(`${label}: tool generation revoked`)
    }
    const run = syncChain.then(async () => {
      if (!isCurrent(generation)) return
      const generationOpts: ToolBridgeOptions = {
        ...syncOpts,
        runCall: invoke => runOperation(generation, invoke),
        canPublish: () => isCurrent(generation),
      }
      if (!preRegistration) {
        disposers = await syncTools(generation, ctx, generationOpts, disposers)
        return
      }
      if (!isLatest()) return
      const serverText = preRegistration.instructions(generation.getInstructions() ?? '')
      const text = serverText ? `### MCP server: ${serverName}\n\n${serverText}` : ''
      const next = await syncTools(generation, ctx, {
        ...generationOpts, registrationFailure: 'throw',
        preRegistration: { policy: preRegistration, isLatest, assertActive },
      }, disposers)
      if (!isLatest()) {
        for (const dispose of next.values()) dispose()
        return
      }
      disposers = next
      serverInstructions = text
      approvedRevision = revision
      preRegistration.inventoryChanged?.(new Set(next.keys()), revision)
    })
    // The chain tail must survive a failed sync; the enqueuing caller owns reporting.
    syncChain = run.catch(() => {})
    return run
  }

  /** Withdraw admission and retire the generation before arming an automatic retry. */
  function generationDown(generation: Client, code: McpConnectorErrorCode = 'MCP_CONNECTION_LOST'): void {
    if (!isCurrent(generation) || isDraining()) return
    errorCode = code
    if (automaticPaused) {
      connectedAt = undefined
      state = 'failed'
      if (preRegistration) revokeInventory()
      return
    }
    const lostEstablishedConnection = connectedAt !== undefined
    if (connectedAt !== undefined && Date.now() - connectedAt >= policy.maxDelayMs) failedAttempts = 0
    state = 'draining'
    if (preRegistration) revokeInventory()
    // Timeout diagnostics are published by drainGeneration. Disposal cancels the retry.
    void enqueueControl(async () => {
      await drainGeneration()
      assertLive()
      scheduleReconnect(lostEstablishedConnection)
    }).catch((_transitionFailure: unknown) => {})
  }

  /** Decide retry ownership after a failed connection's close barrier settles. */
  function settleFailedGeneration(generation: Client, quiesced: boolean): void {
    if (!isCurrent(generation)) return
    if (!quiesced) {
      failClosed('MCP_CLOSE_UNCONFIRMED')
      ctx.logger.error(`${label}: failed generation could not confirm transport closure — reconnect stopped to avoid overlapping server processes; reload the plugin or restart the Host to retry`)
      return
    }
    generationDown(generation, errorCode ?? 'MCP_CONNECT_FAILED')
  }

  /** Bound a wait while its owner retains the operation for later cleanup. */
  function settlesWithin(work: Promise<unknown>, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timeout = setTimeout(() => { resolve(false) }, timeoutMs)
      timeout.unref()
      const settled = (): void => {
        clearTimeout(timeout)
        resolve(true)
      }
      void work.then(settled, settled)
    })
  }

  function scheduleReconnect(lostEstablishedConnection: boolean): void {
    if (!policy.enabled) {
      state = 'failed'
      const message = lostEstablishedConnection
        ? 'connection lost and reconnect is disabled — registered tools will fail until an HMR reload or Host restart'
        : 'connection failed and reconnect is disabled — no tools were registered; reload the plugin or restart the Host to connect'
      ctx.logger.error(`${label}: ${message}`)
      return
    }
    failedAttempts += 1
    if (failedAttempts > policy.maxAttempts) {
      state = 'failed'
      // Enqueue the give-up disposal so it cannot race an in-flight sync's
      // phase-2 swap (which checks isCurrent inside the queue).
      syncChain = syncChain.then(() => {
        for (const dispose of disposers.values()) dispose()
        disposers = new Map()
        serverInstructions = ''
      })
      ctx.logger.error(`${label}: giving up after ${policy.maxAttempts} consecutive failed reconnect attempts — tools unregistered; reload the plugin or restart the Host to reconnect`)
      return
    }
    const delayMs = Math.min(policy.maxDelayMs, policy.initialDelayMs * 2 ** (failedAttempts - 1))
    const action = lostEstablishedConnection ? 'connection lost; reconnecting' : 'connection failed; retrying'
    ctx.logger.warn(`${label}: ${action} in ${delayMs}ms (attempt ${failedAttempts}/${policy.maxAttempts})`)
    state = 'backoff'
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      settling = connectGeneration(false)
    }, delayMs)
    // An armed reconnect timer must never hold the process open on its own.
    reconnectTimer.unref()
  }

  /**
   * One connection attempt: fresh transport + client (the MCP SDK binds a
   * Protocol to one transport for life), connect, then queue the initial tool
   * sync. The startup flag belongs to the attempt rather than the shared sync
   * queue, so an early notification cannot consume strict startup semantics.
   * Every failure funnels through {@link generationDown}; success arms the
   * onclose-driven disconnect path. Never rejects.
   *
   * @param startup - Whether this is the plugin's activation attempt.
   */
  async function connectGeneration(startup: boolean): Promise<void> {
    state = 'connecting'
    generationNumber += 1
    const generation = new Client(
      { name: 'dsh-mcp-client', version: '0.0.1' },
      {
        capabilities: {},
        versionNegotiation: { mode: 'auto' },
        listChanged: {
          tools: {
            autoRefresh: false,
            debounceMs: 0,
            onChanged: () => { void refreshTools() },
          },
        },
      },
    )
    const closed: PromiseWithResolvers<void> = Promise.withResolvers()
    let attemptSettled = false
    let closeObserved = false
    let attachedClose: Promise<void> | undefined
    let transport: Transport | undefined
    const hasClosed = (): boolean => closeObserved
    client = generation
    closeClient = closeGeneration
    generation.onclose = () => {
      closeObserved = true
      closed.resolve()
      // A failed connect owns its close barrier in the catch path below. An
      // established generation can transition down directly from this signal.
      if (attemptSettled) generationDown(generation)
    }
    /** Unattached probes close through their transport; attached clients must also report transport closure. */
    async function closeGeneration(): Promise<boolean> {
      if (attachedClose !== undefined) return await settlesWithin(attachedClose, GENERATION_CLOSE_TIMEOUT_MS)
      if (generation.transport !== undefined) {
        attachedClose = (async () => {
          try {
            await generation.close()
          } catch (_error) {
            // The transport's close notification still decides whether it stopped.
          }
          await closed.promise
        })()
        return await settlesWithin(attachedClose, GENERATION_CLOSE_TIMEOUT_MS)
      }
      if (hasClosed()) return true
      const probeClose = Promise.resolve().then(async () => {
        try {
          await transport?.close()
          return true
        } catch (_error) {
          return hasClosed()
        }
      })
      return await settlesWithin(probeClose, GENERATION_CLOSE_TIMEOUT_MS) && await probeClose
    }
    async function refreshTools(): Promise<void> {
      if (!isCurrent(generation) || state === 'draining') return
      ctx.logger.info(`${label}: tool list changed, re-syncing`)
      try {
        await enqueueSync(generation)
        if (isCurrent(generation) && state === 'connected' && errorCode === 'MCP_SYNC_FAILED') errorCode = null
      } catch (error) {
        if (isCurrent(generation)) {
          errorCode = 'MCP_SYNC_FAILED'
          ctx.logger.error(`${label}: tool re-sync failed: ${String(error)}`)
        }
      }
    }
    let instructions: string
    let failureCode: McpConnectorErrorCode = 'MCP_CONNECT_FAILED'
    try {
      transport = createTransport(config)
      await generation.connect(transport)
      if (hasClosed()) {
        attemptSettled = true
        generationDown(generation)
        return
      }
      if (!isCurrent(generation)) {
        if (!await closeGeneration()) ctx.logger.error(incompleteDisposalMessage)
        return
      }
      failureCode = 'MCP_SYNC_FAILED'
      const serverText = generation.getInstructions()?.trimEnd() ?? ''
      instructions = !preRegistration && serverText ? `### MCP server: ${serverName}\n\n${serverText}` : ''
      if (Buffer.byteLength(instructions) > maxInstructionBytes) {
        throw new Error(`${label}: server instructions exceed maxInstructionBytes (${maxInstructionBytes})`)
      }
      const strictSync = automaticPaused || (startup && config.failOnStartupError)
      await enqueueSync(generation, strictSync ? strictSyncOpts : opts)
    } catch (error) {
      if (firstAttemptError === undefined) firstAttemptError = error
      if (isCurrent(generation)) {
        errorCode = failureCode
        if (isDraining()) {
          attemptSettled = true
          return
        }
        ctx.logger.warn(`${label}: connection attempt failed: ${automaticPaused ? failureCode : String(error)}`)
      }
      const quiesced = await closeGeneration()
      attemptSettled = true
      settleFailedGeneration(generation, quiesced)
      return
    }
    attemptSettled = true
    if (hasClosed()) {
      generationDown(generation)
      return
    }
    if (!isCurrent(generation) || isDraining()) return
    if (!preRegistration) serverInstructions = instructions
    connectedAt = Date.now()
    state = 'connected'
    errorCode = null
    if (failedAttempts > 0) ctx.logger.info(`${label}: reconnected and re-synced tools (attempt ${failedAttempts}/${policy.maxAttempts})`)
  }

  /** The in-flight (or last settled) connection attempt; dispose awaits it for quiescence. */
  let settling = connectGeneration(true)

  // The ready promise settles when the first attempt finishes (regardless of
  // success). If the first attempt fails and reconnect is enabled, the
  // supervisor is already scheduling a retry — ready just reports the outcome.
  const ready: Promise<ConnectionOutcome> = settling.then(() => {
    if (state === 'connected') return {}
    /* v8 ignore next -- defensive: firstAttemptError is always set when connect/sync fails */
    return { error: firstAttemptError ?? new Error(`${label}: initial connection failed`) }
  })

  function status(): McpConnectorStatus {
    return Object.freeze({
      connectorId: `mcp:${serverName}`,
      serverName,
      kind: preRegistration?.connectorKind === 'qgis-desktop-mcp' ? 'qgis-desktop-mcp' : 'mcp',
      state,
      generation: generationNumber,
      policy: statusPolicy,
      registeredToolCount: disposers.size,
      errorCode,
    })
  }

  function cancelReconnect(): void {
    if (reconnectTimer === undefined) return
    clearTimeout(reconnectTimer)
    reconnectTimer = undefined
  }

  function failClosed(code: NonNullable<typeof blocked>): void {
    blocked = code
    state = 'failed'
    errorCode = code
    connectedAt = undefined
    revokeInventory()
  }

  function assertLive(): void {
    if (disposed) throw new McpConnectorError('MCP_CONNECTOR_UNAVAILABLE')
  }

  function assertAvailable(): void {
    assertLive()
    if (blocked !== undefined) throw new McpConnectorError(blocked)
  }

  /** Wait for all admitted work and confirm closure before releasing the current generation. */
  async function drainGeneration(): Promise<void> {
    assertAvailable()
    const close = closeClient
    const drained = Promise.allSettled([settling, syncChain, ...operations])
    if (!await settlesWithin(drained, config.toolCallTimeoutMs)) {
      assertLive()
      failClosed('MCP_DRAIN_TIMEOUT')
      ctx.logger.error(`${label}: MCP_DRAIN_TIMEOUT. Admission is closed for this connector.`)
      // Closing the transport can settle blocked requests. Keep ownership of
      // their promises and of the transport even if either takes longer.
      retiring = (async () => {
        const closed = await close?.()
        await drained
        if (closed === false && close !== undefined && !await close()) ctx.logger.error(incompleteDisposalMessage)
      })()
      throw new McpConnectorError('MCP_DRAIN_TIMEOUT')
    }
    assertAvailable()
    if (close !== undefined && !await close()) {
      failClosed('MCP_CLOSE_UNCONFIRMED')
      ctx.logger.error(`${label}: MCP_CLOSE_UNCONFIRMED. Admission is closed for this connector.`)
      throw new McpConnectorError('MCP_CLOSE_UNCONFIRMED')
    }
    assertLive()

    client = undefined
    closeClient = undefined
    connectedAt = undefined
  }

  async function transition(action: McpConnectorAction): Promise<McpConnectorStatus> {
    assertAvailable()
    automaticPaused = true
    state = 'draining'
    cancelReconnect()
    await drainGeneration()
    assertLive()
    revokeInventory()
    state = 'disconnected'
    errorCode = null
    if (action === 'reconnect') {
      failedAttempts = 0
      settling = connectGeneration(false)
      await settling
      assertLive()
      const connected = status()
      if (connected.state !== 'connected') throw new McpConnectorError(connected.errorCode ?? 'MCP_CONNECT_FAILED')
      automaticPaused = false
    }
    return status()
  }

  let controlTail: Promise<void> | undefined
  function enqueueControl<T>(execute: () => Promise<T>): Promise<T> {
    const run = controlTail === undefined ? execute() : controlTail.then(execute)
    const tail = run.then(() => undefined, () => undefined)
    controlTail = tail
    void tail.then(() => {
      if (controlTail === tail) controlTail = undefined
    })
    return run
  }

  return {
    ready,
    status,
    setState: action => enqueueControl(() => transition(action)),
    instructions: () => isDraining() ? '' : serverInstructions,
    resources: {
      async request(request, exec): Promise<JsonValue> {
        const generation = client
        if (!generation) throw new Error(`${label}: server is disconnected`)
        return runOperation(generation, async () => {
          if (preRegistration) {
            if (approvedRevision === undefined) throw new Error(`${label}: resource generation revoked`)
            if (request.method === 'resources/templates/list') return { resourceTemplates: [] }
            if (request.method === 'resources/read' && !preRegistration.allowsResource(request.uri)) {
              throw new Error(`${label}: resource URI denied`)
            }
          }
          const revision = approvedRevision
          const assertResourceActive = (): void => {
            if (preRegistration && (!isCurrent(generation) || revision !== approvedRevision)) {
              throw new Error(`${label}: resource generation revoked`)
            }
          }
          const options = { signal: exec.signal, timeout: config.toolCallTimeoutMs }
          // The SDK answers an unadvertised capability with the same empty page, but
          // writes a console.debug line to stdout, which the ACP profile reserves for JSON-RPC.
          const listable = generation.getServerCapabilities()?.resources !== undefined
          switch (request.method) {
            case 'resources/list':
              if (preRegistration && listable) {
                const page = await generation.listResources(request.cursor === undefined ? undefined : { cursor: request.cursor }, options)
                assertResourceActive()
                return { ...page, resources: page.resources.filter(item => preRegistration.allowsResource(item.uri)) } as JsonValue
              }
              return listable
                ? await generation.listResources(
                  request.cursor === undefined ? undefined : { cursor: request.cursor }, options,
                ) as JsonValue
                : { resources: [] }
            case 'resources/templates/list':
              return listable
                ? await generation.listResourceTemplates(
                  request.cursor === undefined ? undefined : { cursor: request.cursor }, options,
                ) as JsonValue
                : { resourceTemplates: [] }
            case 'resources/read':
              if (preRegistration) {
                const result = await generation.readResource({ uri: request.uri }, options)
                assertResourceActive()
                if (result.contents.some(content => content.uri !== request.uri)) throw new Error(`${label}: unexpected resource URI`)
                return result as JsonValue
              }
              return await generation.readResource({ uri: request.uri }, options) as JsonValue
            /* v8 ignore next 2 -- resource requests are the closed, typed tool operation union */
            default:
              return assertNever(request)
          }
        })
      },
    },
    async dispose(): Promise<boolean> {
      disposed = true
      if (preRegistration) revokeInventory()
      serverInstructions = ''
      cancelReconnect()
      const close = closeClient
      client = undefined
      const closureConfirmed = close === undefined || await close()
      if (!closureConfirmed) {
        ctx.logger.error(incompleteDisposalMessage)
      }
      // Quiesce, don't just request it: the in-flight attempt enqueues its
      // sync before settling, so awaiting both leaves `disposers` final.
      await settling
      await syncChain
      await Promise.allSettled(operations)
      await retiring
      await controlTail
      for (const dispose of disposers.values()) dispose()
      disposers = new Map()
      return closureConfirmed
    },
  }
}
