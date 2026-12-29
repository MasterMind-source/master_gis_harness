/** Session-bound Studio actions. PNG bytes and WebSocket protocols stay outside tool results. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { QgisStudio } from './index.ts'
import type { ModeAPeer, ModeAGateway } from './mode-a-gateway.ts'
import type { LeaseKey, ProjectLease } from './project.ts'
import { closedProject, discardGuard, draftGuard, StudioError, wire } from './protocol.ts'
import { approvedProject } from './workspace.ts'

/** Gateway metadata carried by the Host, separate from the user's RPC arguments. */
export interface DesktopInvocation {
  readonly peer: ModeAPeer & { readonly interactions: 'answer' | 'none' }
  readonly signal: AbortSignal
  readonly service: string
  readonly request: { readonly namespace: string; readonly method: string; readonly args: Readonly<Record<string, unknown>> }
}

type DesktopAction = 'mode_a_start' | 'mode_a_ticket'
type Ticket = ReturnType<ModeAGateway['mint']>
type Agent = NonNullable<ToolRunContext['agent']>
interface DesktopCall {
  id: ToolRunContext['callId']
  agent: Agent
  action: DesktopAction
  key: LeaseKey
  peer: ModeAPeer
  reply?: Ticket | { backend: Ticket['backend'] }
}

const toolName = 'gis.qgis.handover'

/** Only the authenticated Host invocation receives the single-use WebSocket protocol. */
export class DesktopCalls {
  private readonly active = new AsyncLocalStorage<DesktopCall>()

  constructor(private readonly ctx?: Context) {}

  /** Admit only a direct, interactive Gateway call on the original top-level Session.
   * Agent-initiated tools and background or resumed workflows cannot inherit this authority.
   * @param sessionId - Session resolved by the workspace lookup.
   * @param root - Workspace from that lookup.
   * @param invocation - Host invocation, absent for local calls.
   * @param method - Exact receiving method.
   * @param signal - Gateway-provided method lifetime.
   * @returns The live Agent and originating Peer, or undefined when admission fails.
   */
  origin(sessionId: Agent['id'], root: string, invocation: DesktopInvocation | undefined,
    method: string, signal: AbortSignal): { agent: Agent; peer: DesktopInvocation['peer'] } | undefined {
    const service = method === 'qgisDesktop' ? 'gisDataPreview' : 'gisComputerUse'
    const peer = invocation?.peer
    if (!invocation || !peer || !peer.id || peer.principal.kind !== 'owner' || peer.interactions !== 'answer'
      || peer.signal.aborted || signal.aborted || invocation.signal !== signal || invocation.service !== service
      || invocation.request.namespace !== service || invocation.request.method !== method
      || invocation.request.args.workspaceFileScopeId !== sessionId) return
    const agents = this.ctx?.get('agents')
    const agent = agents?.get(sessionId)
    const session = this.ctx?.get('sessions')?.get(sessionId)
    if (!agents || agents.currentInitiator() || !agent || agent.id !== sessionId || !session || agent.session !== session
      || session.id !== sessionId || session.header.cwd !== root || session.header.isSeeded
      || session.header.parentSession !== undefined || session.header.origin !== undefined
      || (session.header.delegationDepth ?? 0) !== 0 || session.inheritedEventCount !== 0) return
    return { agent, peer }
  }

  /** Run an owner request through the Session's ordinary tool policy and executor.
   * @param sessionId - Authenticated workspace Session.
   * @param root - Workspace from the same lookup.
   * @param action - Start the desktop or request a connection.
   * @param projectId - Approved project identifier.
   * @param leaseGeneration - Generation returned by begin.
   * @param invocation - Direct desktop request from the Gateway.
   * @param signal - Request lifetime.
   * @returns Backend or private connection descriptor for the parent page.
   */
  async run(sessionId: Agent['id'], root: string, action: DesktopAction, projectId: string,
    leaseGeneration: number, invocation: DesktopInvocation, signal: AbortSignal): Promise<NonNullable<DesktopCall['reply']>> {
    const ctx = this.ctx
    const origin = this.origin(sessionId, root, invocation, 'qgisDesktop', signal)
    if (!origin || !ctx?.get('webServer') || !ctx.get('connection')
      || !['mode_a_start', 'mode_a_ticket'].includes(action)) throw new StudioError('STALE_LEASE')
    const { agent, peer } = origin
    const id = randomUUID() as ToolRunContext['callId']
    const call: DesktopCall = { id, agent, peer, action, key: { sessionId, projectId, leaseGeneration } }
    const lifetime = AbortSignal.any([signal, peer.signal])
    const batch = await this.active.run(call, () => ctx.tools.execute({
      agent, signal: lifetime,
      calls: [{ type: 'tool-call', name: toolName, id, arguments: JSON.stringify({ action, projectId, leaseGeneration }) }],
    }))
    lifetime.throwIfAborted()
    if (batch.results[0]?.result.isError !== false || !call.reply) throw new StudioError('MODE_A_FAILED')
    return call.reply
  }

  /** Only the exact delegated call can use the admitted peer.
   * @internal
   * @param exec - Tool execution identity.
   * @param action - Requested desktop operation.
   * @param key - Desktop lease supplied to the tool.
   * @returns The matching Host call for private replies.
   */
  authorize(exec: ToolRunContext, action: DesktopAction, key: LeaseKey): DesktopCall {
    const call = this.active.getStore()
    if (!call || call.id !== exec.callId || call.agent !== exec.agent || call.action !== action
      || call.peer.signal.aborted || call.key.sessionId !== key.sessionId || call.key.projectId !== key.projectId
      || call.key.leaseGeneration !== key.leaseGeneration) throw new StudioError('STALE_LEASE')
    return call
  }
}

interface OpenConfig {
  python: string
  timeoutMs: number
  registryRoot?: string | undefined
}

async function approved(root: string, projectPath: string, config: OpenConfig) {
  await approvedProject(root, projectPath)
  return {
    workspaceRoot: root, projectPath, python: config.python, timeoutMs: config.timeoutMs,
    registryRoot: config.registryRoot, initialRevision: 1,
  }
}

function publicLease({ mode, projectId, leaseGeneration, projectRevision, baseSha256 }: ProjectLease) {
  return { mode, projectId, leaseGeneration, projectRevision, baseSha256 }
}

/** @param studio - Session-scoped project registry.
 * @param config - Operator-approved PyQGIS runtime and asset registry. Omission disables tool opens.
 * @returns Studio actions for the executing Session and its approved workspace.
 * Status rejects untrusted workspaces and reports a closed project without starting a worker.
 * Desktop unavailability includes Mode B guidance.
 */
export function handoverTool(studio: QgisStudio, config?: OpenConfig) {
  return defineTool({
    name: toolName,
    description: 'Use only when the task requires an existing .qgz or .qgs project. Inspect standalone data with file or format-specific tools. '
      + 'Open the target project by projectPath. Use list_projects only when the task requires a project and its path is unknown. '
      + 'Use switch with the current projectId and leaseGeneration and the next projectPath. '
      + 'Check draftRecovery on open or status. Use recover_draft, discard_draft or save with the current lease. '
      + 'Render a view {width,height,extent:[west,south,east,north]} '
      + 'at projectRevision, then pick a pixel {x,y,layerId?} with that revision and requestSeq. Check status for the open project. '
      + 'Use mode_a_probe only when the task requests desktop editing, then begin with a clean project. Only an authenticated viewer can start or '
      + 'request a ticket. Commit to replace the saved project or abort to discard the copy using projectId and '
      + 'leaseGeneration from begin. Use interact at projectRevision for layer styling, filters, attribute pages, '
      + 'map selection and print layout items. Close releases the lock and keeps the draft.',
    parameters: {
      action: { type: 'string', required: true, enum: ['status', 'begin', 'commit', 'abort', 'open', 'render', 'pick',
        'mode_a_probe', 'mode_a_start', 'mode_a_ticket', 'close', 'interact',
        'list_projects', 'switch', 'recover_draft', 'discard_draft', 'save'] },
      projectId: { type: 'string' },
      leaseGeneration: { type: 'integer' },
      layoutId: { type: 'string', description: 'Optional print layout ID for render.' },
      projectPath: { type: 'string' },
      projectRevision: { type: 'integer' },
      requestSeq: { type: 'integer' },
      view: { type: 'object', additionalProperties: true },
      pixel: { type: 'object', additionalProperties: true },
      draft: { type: 'object', additionalProperties: true, description: 'For discard_draft, supply projectDigest, revision and lease '
        + 'in draft and the current projectRevision separately. These draft fields are optional for recover_draft.' },
      command: { type: 'object', additionalProperties: true, description: 'For interact, pass an action and its fields. '
        + 'set_layer_style uses layerId and opacity (0..1), colorRamp (named palette or hex stops), or classification. '
        + 'Classification kind is single, categorized or graduated. Use a vector field or raster band. '
        + 'Graduated uses classes (2..12) and method equal_interval, quantile, jenks or pretty. '
        + 'set_layer_filter uses layerId and expression (null clears). query_attributes uses layerId and optional '
        + 'offset, limit (up to 200), filterExpression, selectedOnly and orderBy {field,direction} (asc or desc). '
        + 'select_features uses layerId, mode (replace, add, toggle or clear), and fids, bbox, or point {x,y,tolerance} '
        + 'in project coordinates. Clear takes no target. '
        + 'inspect_layout uses layoutId. update_layout_item uses layoutId, itemId and changes with xMm, yMm, '
        + 'widthMm, heightMm, rotation, visible, text, fontSize, extent, scale, or title as applicable.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args: unknown, value: object) => [{ type: 'text' as const, text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const { action, projectId, leaseGeneration, projectPath, layoutId, view, pixel, projectRevision, requestSeq, command } = args
      const { agent, signal } = exec
      signal.throwIfAborted()
      const session = agent?.session
      if (!agent || !session?.header.cwd) throw new ToolArgsError(['Open a QGIS Studio project in this Session.'])
      const sessionId = session.id
      const root = session.header.cwd
      try {
        if (action === 'mode_a_probe') {
          return await studio.modeA.probe()
        }
        const key = projectId && leaseGeneration !== undefined ? { sessionId, projectId, leaseGeneration } : undefined
        if ((projectId !== undefined || leaseGeneration !== undefined) && !key) {
          throw new ToolArgsError(['Supply projectId and leaseGeneration together.'])
        }
        if (action === 'list_projects') {
          if (agent.id !== sessionId) throw new StudioError('INVALID_INPUT')
          await studio.requireTrustedWorkspace(root)
          signal.throwIfAborted()
          return await studio.listProjects(root)
        }
        if (action === 'switch') {
          if (!config || !projectPath || agent.id !== sessionId) throw new StudioError('INVALID_INPUT')
          if (!key) throw new ToolArgsError(['Supply the current projectId and leaseGeneration to switch projects.'])
          await studio.requireTrustedWorkspace(root)
          const binding = await approved(root, projectPath, config)
          signal.throwIfAborted()
          const { state, lease, draftRecovery } = await studio.switchProject(key, binding)
          return { ...publicLease(lease), state, draftRecovery }
        }
        if (action === 'open') {
          if (key) throw new ToolArgsError(['Open a project without projectId or leaseGeneration.'])
          if (!config || !projectPath || agent.id !== sessionId) throw new StudioError('INVALID_INPUT')
          await studio.requireTrustedWorkspace(root)
          const binding = await approved(root, projectPath, config)
          signal.throwIfAborted()
          await studio.open(sessionId, binding)
          if (signal.aborted) {
            await studio.close(sessionId)
            signal.throwIfAborted()
          }
        }
        if (action === 'status') {
          await studio.requireTrustedWorkspace(root)
          signal.throwIfAborted()
        }
        const worker = studio.current(sessionId, root, key)
        if (action === 'recover_draft' || action === 'discard_draft' || action === 'save') {
          if (!key) throw new ToolArgsError(['Supply the current projectId and leaseGeneration for this draft or save action.'])
          if (action === 'save') {
            const { lease, ...state } = await studio.save(key, projectRevision)
            return { ...publicLease(lease), ...state }
          }
          if (action === 'discard_draft') {
            const guard = discardGuard.safeParse({ draft: args.draft, projectRevision })
            if (!guard.success) throw new StudioError('INVALID_INPUT')
            const { lease, ...state } = await studio.discardDraft(key, guard.data.draft, guard.data.projectRevision)
            return { ...publicLease(lease), ...state }
          }
          const guard = draftGuard.safeParse(args.draft ?? {})
          const requested = wire.view.optional().safeParse(view)
          if (!guard.success || !requested.success) throw new StudioError('INVALID_INPUT')
          const { preview, lease, ...result } = await studio.recoverDraft(key, guard.data, requested.data)
          const { png, ...frame } = preview
          return { ...publicLease(lease), ...result, preview: { ...frame, bytes: png.length } }
        }
        if (action === 'interact') {
          const parsed = wire.interaction.safeParse(command)
          if (!parsed.success || projectRevision === undefined) throw new StudioError('INVALID_INPUT')
          return await worker.interact(projectRevision, parsed.data)
        }
        if (action === 'close') {
          await studio.close(sessionId)
          return { mode: 'closed' }
        }
        if (action === 'render') {
          if (layoutId !== undefined) {
            if (projectRevision === undefined || view !== undefined) throw new StudioError('INVALID_INPUT')
            const { png, ...metadata } = await worker.renderLayout(layoutId, projectRevision)
            return { ...metadata, bytes: png.length }
          }
          const parsed = wire.view.safeParse(view)
          if (!parsed.success || projectRevision === undefined) throw new StudioError('INVALID_INPUT')
          const { width, height, extent, requestSeq } = await worker.render(parsed.data, projectRevision)
          return { projectRevision, requestSeq, width, height, extent }
        }
        if (action === 'pick') {
          const parsed = wire.pixel.safeParse(pixel)
          if (!parsed.success || projectRevision === undefined || requestSeq === undefined) throw new StudioError('INVALID_INPUT')
          const selection = await worker.pick({ projectRevision, requestSeq }, parsed.data)
          if (!selection) return { selection: null }
          await studio.verifySelection(sessionId, root, selection)
          const { fids, ...hit } = selection
          return { selection: { ...hit, ...(fids ? { fids } : {}) } }
        }
        if (action === 'open' || action === 'status' || action === 'begin') {
          const lease = action === 'begin' ? await studio.beginModeAHandover(sessionId) : studio.lease(sessionId)
          const summary = publicLease(lease)
          if (lease.mode !== 'mode_b' || action === 'begin') return summary
          const { draftRecovery, state } = await studio.projectState(sessionId, root)
          return { ...summary, projectRevision: state.project.revision, state, draftRecovery }
        }
        if (!key) {
          throw new ToolArgsError([action === 'commit' || action === 'abort'
            ? 'Commit and abort require the projectId and leaseGeneration returned by begin.'
            : 'Supply the projectId and leaseGeneration returned by begin.'])
        }
        if (action === 'mode_a_start' || action === 'mode_a_ticket') {
          const call = studio.desktop.authorize(exec, action, key)
          studio.computerUse.checkDesktop(key)
          if (action === 'mode_a_start') {
            call.reply = await studio.modeA.start(key)
            return call.reply
          }
          const ticket = studio.modeA.gateway.mint(key, call.peer)
          call.reply = ticket
          return { backend: ticket.backend, expiresAt: ticket.expiresAt, viewer: ticket.viewer }
        }
        const result = action === 'commit' ? await studio.commitModeAHandover(key) : await studio.abortModeAHandover(key)
        return { mode: result.mode, projectId: key.projectId, leaseGeneration: key.leaseGeneration, projectRevision: result.projectRevision,
          ...('newSha256' in result && typeof result.newSha256 === 'string' ? { newSha256: result.newSha256 } : {}) }
      } catch (error) {
        if (error instanceof StudioError) {
          if (action === 'status' && error.code === 'CLOSED') return closedProject
          if (error.code === 'MODE_A_UNAVAILABLE') throw new StudioError('QGIS_VIEWER_UNAVAILABLE', { cause: error })
          if (error.code === 'INVALID_INPUT' || error.code === 'INVALID_EXPRESSION') throw new ToolArgsError([error.message])
        }
        throw error
      }
    },
  })
}
