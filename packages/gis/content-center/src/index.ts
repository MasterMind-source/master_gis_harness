/** Owner-only Host operations for the GIS workbench content center. */
import type { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  connectorRow, dispatchGisTool, isLibSelection, readDomain, readInventory, readSkills,
} from './read-model.ts'
import type { ConnectorContent, ContentId, ContentRef, GisContentInspection, GisContentInventory, SkillRescanResult } from './types.ts'

export type { GisContentInspection, GisContentInventory } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Owner inventory and controlled actions over the selected live Session. */
    gisContentCenter: GisContentCenter
  }
}

const sessionUnavailable = () => new RemoteError('gis-content-center/session-unavailable',
  'Open an active Session as the Host owner.', {})
const operationUnavailable = (message: string) =>
  new RemoteError('gis-content-center/operation-unavailable', message, {})
const invalidSelection = () => new RemoteError('gis-content-center/invalid-selection',
  'Select an item or exact Lib tools from the current Session inventory.', {})

const domains: readonly ContentRef['domain'][] = ['packs', 'assets', 'skills', 'extensions', 'connectors', 'grants']
const connectorActions: readonly string[] = ['reconnect', 'disconnect']
const sessionIdOf = (sessionId: SessionId) => sessionId
const displayId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/u

/** Session-scoped content inventory and delegates to the existing Skill, Lib and MCP owners. */
export class GisContentCenter extends TypertRemoteService {
  /** @param ctx - Owning Host context. */
  constructor(ctx: Context) { super(ctx, 'gisContentCenter') }

  private access(sessionId: SessionId) {
    const invocation = this.ctx.invocation
    const peer = invocation?.peer
    if (!invocation || peer?.principal.kind !== 'owner' || typeof sessionId !== 'string') throw sessionUnavailable()
    const signal = AbortSignal.any([invocation.signal, peer.signal])
    if (signal.aborted) throw sessionUnavailable()
    const session = this.ctx.get('sessions')?.get(sessionId)
    if (!session) throw sessionUnavailable()
    const agent = this.ctx.get('agents')?.get(sessionId)
    const check = () => {
      if (signal.aborted || this.ctx.get('sessions')?.get(sessionId) !== session
        || this.ctx.get('agents')?.get(sessionId) !== agent || (agent && agent.session !== session)) {
        throw sessionUnavailable()
      }
    }
    check()
    return { session, agent, signal, check }
  }

  /** List the safe inventory over all content owners.
   * @param sessionId - Active Session of the Host owner.
   * @returns Detached observations, with unavailable domains identified separately.
   */
  @Remote({ resources: { session: sessionIdOf } })
  async listContent(sessionId: SessionId): Promise<GisContentInventory> {
    const access = this.access(sessionId)
    try {
      const result = await readInventory(this.ctx, access)
      access.check()
      return result
    } catch (_failure) {
      access.check()
      throw operationUnavailable('Could not read the GIS inventory. Check the active GIS profile.')
    }
  }

  /** Inspect one safe inventory row using its domain and opaque ID.
   * @param sessionId - Active Session of the Host owner.
   * @param domain - Domain of the selected item.
   * @param id - Item ID from the Session inventory.
   * @returns A summary of at most 4 KiB, or null when the item is absent.
   */
  @Remote({ resources: { session: sessionIdOf } })
  async inspectContent(sessionId: SessionId, domain: ContentRef['domain'], id: ContentId): Promise<GisContentInspection | null> {
    const access = this.access(sessionId)
    if (!domains.includes(domain) || typeof id !== 'string' || !displayId.test(id)) throw invalidSelection()
    try {
      const rows = await readDomain(this.ctx, access, domain)
      access.check()
      const row = rows.find(row => row.id === id)
      if (!row) return null
      if (Buffer.byteLength(JSON.stringify(row)) <= 4096) return row
    } catch (_failure) {
      access.check()
    }
    throw operationUnavailable('Could not inspect the selected item. Refresh the GIS inventory.')
  }

  /** Replace the selection while the Agent holds an idle maintenance slot.
   * @param sessionId - Active Session of the Host owner.
   * @param tools - Complete desired list of exact Lib tool names.
   * @returns Selection accepted by the thematic tool owner for the next turn.
   */
  @Remote({ resources: { session: sessionIdOf } })
  async setActiveTools(sessionId: SessionId, tools: readonly string[]): Promise<{
    readonly requested: readonly string[]
    readonly effectTiming: 'next-turn'
  }> {
    const access = this.access(sessionId)
    if (!isLibSelection(tools)) throw invalidSelection()
    const requested = [...tools].sort()
    const { agent, signal, check } = access
    if (!agent) throw sessionUnavailable()
    const failure = 'The Lib tool selection could not be confirmed. Refresh the inventory and check that the Session is idle.'
    try {
      const status = await agent.runMaintenance(lease => dispatchGisTool(this.ctx, agent,
        AbortSignal.any([signal, lease]), check, 'gis_set_active_tools', { names: requested }))
      check()
      if (typeof status === 'object' && status !== null && 'status' in status && status.status === 'STAGED') {
        return { requested, effectTiming: 'next-turn' }
      }
    } catch (_failure) {
      check()
    }
    throw operationUnavailable(failure)
  }

  /** Refresh discovery for the Session's canonical workspace skill directory.
   * @param sessionId - Active Session of the Host owner.
   * @returns Refreshed diagnostics with the configured model and user policy applied.
   */
  @Remote({ resources: { session: sessionIdOf } })
  async rescanSkills(sessionId: SessionId): Promise<SkillRescanResult> {
    const access = this.access(sessionId)
    try {
      const result = await readSkills(this.ctx, access, true)
      access.check()
      return result
    } catch (_failure) {
      access.check()
      return { complete: false, degradedReason: 'SKILL_RESCAN_UNAVAILABLE', skills: [] }
    }
  }

  /** Request a controlled change to the Session's connector transport.
   * @param sessionId - Active Session of the Host owner.
   * @param connectorId - Connector from the Session inventory.
   * @param action - Reconnect after draining or disconnect.
   * @returns The safe status observed after the connector owner settles the change.
   */
  @Remote({ resources: { session: sessionIdOf } })
  async setConnectorState(sessionId: SessionId, connectorId: ContentId,
    action: 'reconnect' | 'disconnect'): Promise<ConnectorContent> {
    const access = this.access(sessionId)
    if (typeof connectorId !== 'string' || !/^mcp:[A-Za-z0-9_-]{1,32}$/u.test(connectorId)
      || !connectorActions.includes(action)) throw invalidSelection()
    const service = this.ctx.root.get('mcpConnectors')
    try {
      if (service?.readStatus(access.session).some(row => row.connectorId === connectorId)) {
        const status = connectorRow(await service.setConnectorState(access.session, connectorId, action))
        access.check()
        if (status) return status
      }
    } catch (_failure) {
      access.check()
    }
    throw operationUnavailable('The connector state could not be confirmed. Refresh the Session inventory.')
  }
}

/** Mount the owner-only Host service.
 * @param ctx - Owning Cordis plugin context.
 */
export function apply(ctx: Context): void { new GisContentCenter(ctx) }
