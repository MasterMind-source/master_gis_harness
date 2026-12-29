/** Owner operations on the active Studio project. Studio retains the locks and draft data. */
import { randomUUID } from 'node:crypto'
import { isAbsolute, relative, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import type { ComputerUseResult, QgisFrame, QgisPixel, QgisSelectionIdentity, QgisTicket } from './types.ts'
import type { QgisExtent, QgisFrameKey, QgisInteraction, QgisInteractionValue, QgisLayer } from './qgis-interaction.ts'
import type {
  QgisDraftIdentity, QgisDraftRecovery, QgisLayout, QgisLayoutCommand, QgisLayoutItem, QgisProjectError,
  QgisProjectGuard, QgisProjectRequest, QgisProjectResult,
} from './qgis-project.ts'
import { withPreviewFile } from './preview.ts'

interface StudioView {
  width: number
  height: number
  extent: QgisExtent
}
interface StudioSnapshot {
  project: {
    path: string
    revision: number
    title: string
    sha256: string
    crs: string
    dirty: boolean
  }
  layers: QgisLayer[]
  layouts: (QgisLayout & { frames: { extent: QgisExtent; crs: string }[] })[]
}
type Lease = QgisProjectGuard & { sessionId: string; mode: string }
type LeaseKey = Pick<Lease, 'sessionId' | 'projectId' | 'leaseGeneration'>
interface StudioState {
  state: StudioSnapshot
  lease: Lease
  draftRecovery: QgisDraftRecovery
}

interface StudioWorker {
  readonly projectRevision: number
  preview(path: string, pixel: QgisPixel | null): Promise<QgisFrame & StudioView>
  inspect(): Promise<StudioSnapshot>
  interact(revision: number, command: QgisInteraction): Promise<QgisInteractionValue>
  interact(revision: number, command: QgisLayoutCommand): Promise<{
    action: 'inspect_layout'
    projectRevision: number
    items: QgisLayoutItem[]
  } | { action: 'update_layout_item'; projectRevision: number; item: QgisLayoutItem }>
  render(view: StudioView, revision: number): Promise<QgisFrameKey>
  renderDefault(revision: number): Promise<QgisFrameKey>
  renderLayout(layoutId: string, revision: number): Promise<{ png: Buffer }>
}

/** Local view of the Studio service. Its provider remains optional for static previews. */
export interface Studio {
  requireTrustedWorkspace(root: string): Promise<void>
  current(sessionId: string, root: string, key?: LeaseKey): StudioWorker
  projectState(sessionId: string, root: string): Promise<StudioState>
  save(key: LeaseKey, revision: number): Promise<StudioState>
  recoverDraft(key: LeaseKey, draft: QgisDraftIdentity, view?: StudioView): Promise<StudioState>
  discardDraft(key: LeaseKey, draft: QgisDraftIdentity, projectRevision: number): Promise<StudioState>
  modeA?: { probe(): Promise<{ available: true } | {
    available: false
    code: 'QGIS_VIEWER_UNAVAILABLE'
    fallbackMode: 'mode-b'
  }> }
  desktop: {
    origin(sessionId: WorkspaceFileScope['sessionId'], root: string, invocation: RemoteInvocation,
      method: string, signal: AbortSignal): object | undefined
    run(sessionId: WorkspaceFileScope['sessionId'], root: string, action: 'mode_a_start' | 'mode_a_ticket',
      projectId: string, leaseGeneration: number, invocation: RemoteInvocation, signal: AbortSignal): Promise<QgisTicket | { backend: 'xpra' | 'vnc' }>
  }
  computerUse: {
    dispatch(sessionId: WorkspaceFileScope['sessionId'], root: string, invocation: RemoteInvocation,
      method: string, request: unknown, signal: AbortSignal): Promise<ComputerUseResult>
  }
  verifySelection(sessionId: string, root: string, selection: QgisSelectionIdentity): Promise<{ path: string; sha256: string }>
}

/**
 * Resolve direct owner calls only. A workflow continuation or delegated tool has no matching Gateway invocation.
 * @param ctx - Call-derived Gateway context.
 * @param scope - Resolved Session and workspace.
 * @param deployment - Configured preview root.
 * @param method - Receiving method, including qgisDesktop.
 * @param signal - Exact method signal issued by the Gateway.
 * @returns Studio and the original Host invocation, or undefined if the workspace is outside
 * the deployment, Studio is unavailable, or the caller lacks live desktop access.
 */
export function desktopAccess(ctx: Context, scope: WorkspaceFileScope, deployment: string,
  method: string, signal: AbortSignal): { studio: Studio; invocation: RemoteInvocation } | undefined {
  const invocation = ctx.invocation
  if (!invocation) return
  const { sessionId, workspaceRoot } = scope
  const workspace = relative(deployment, workspaceRoot)
  if (workspace === '..' || workspace.startsWith('..' + sep) || isAbsolute(workspace)) return
  const studio = ctx.get('gisQgisStudio') as Studio | undefined
  if (studio?.desktop.origin(sessionId, workspaceRoot, invocation, method, signal)) return { studio, invocation }
}

/** Size cap for a project admitted to the preview sidebar. */
export const studioProjectMaxBytes = 256 * 1024 * 1024

function layerMetadata(layers: QgisLayer[]): QgisLayer[] {
  return layers.map(({ layerId, name, kind, visible }) => ({ layerId, name, kind, visible }))
}

/** Attach layer metadata from the same project revision as the rendered frame.
 * @param worker - Active Studio worker.
 * @param frame - Frame already verified by Studio.
 * @returns The frame with edit metadata. Rejects if the project revision has changed.
 */
export async function editableFrame(worker: StudioWorker, frame: QgisFrame & StudioView): Promise<QgisFrame> {
  const { project, layers } = await worker.inspect()
  if (project.revision !== frame.projectRevision || worker.projectRevision !== frame.projectRevision) {
    throw new Error('Studio frame changed while reading layers')
  }
  const { width, height, extent } = frame
  return { ...frame, interaction: { width, height, extent, layers: layerMetadata(layers), dirty: project.dirty } }
}

const projectList = z.object({ projects: z.array(z.string()).max(256), truncated: z.boolean() })

type EntryAction = { action: 'list_projects' } | { action: 'open'; projectPath: string }
  | { action: 'switch'; projectPath: string; projectId: string; leaseGeneration: number; projectRevision: number }

async function enterWorkspace(ctx: Context, scope: WorkspaceFileScope, args: EntryAction, signal: AbortSignal) {
  const { sessionId, workspaceRoot } = scope
  const agent = ctx.get('agents')?.get(sessionId)
  const tools = ctx.get('tools') as {
    execute(input: {
      agent: NonNullable<typeof agent>
      signal: AbortSignal
      calls: { type: 'tool-call'; name: string; id: string; arguments: string }[]
    }): Promise<{ results: { result: { isError: boolean; value?: unknown } }[] }>
  } | undefined
  if (!tools || !agent || agent.id !== sessionId || agent.session !== ctx.get('sessions')?.get(sessionId)
    || agent.session.header.cwd !== workspaceRoot) return undefined
  signal.throwIfAborted()
  const reply = await tools.execute({ agent, signal, calls: [
    { type: 'tool-call', name: 'gis.qgis.handover', id: randomUUID(), arguments: JSON.stringify(args) },
  ] })
  const result = reply.results[0]?.result
  return result?.isError === false ? result : undefined
}

/** Map a Studio failure to a sidebar code without exposing Host paths or error messages.
 * @param error - A worker or Studio failure.
 * @returns A path-free failure category for the sidebar.
 */
export function projectError(error: unknown): QgisProjectError {
  const code = error instanceof Error && 'code' in error ? error.code : null
  switch (code) {
    case 'INVALID_INPUT':
    case 'INVALID_EXPRESSION':
    case 'DRAFT_PENDING':
    case 'DRAFT_STALE':
    case 'BUSY':
    case 'WRITE_UNKNOWN':
    case 'UNTRUSTED_WORKSPACE':
    case 'NO_QGIS_PROJECT':
    case 'QGIS_VIEWER_UNAVAILABLE':
      return code
    case 'CLOSED':
      return 'NO_QGIS_PROJECT'
    case 'MODE_A_UNAVAILABLE':
      return 'QGIS_VIEWER_UNAVAILABLE'
    case 'STALE':
    case 'STALE_LEASE':
    case 'DATA_CHANGED':
    case 'CAS_CONFLICT':
      return 'STALE'
    default:
      return 'UNAVAILABLE'
  }
}

function viewFromExtent(extent: QgisExtent): StudioView {
  return { width: 768, height: 512, extent }
}

function validExtent([west, south, east, north]: QgisExtent) {
  return [west, south, east, north].every(Number.isFinite) && west < east && south < north
}

async function renderedFrame(worker: StudioWorker, { project, layouts }: StudioSnapshot, requested?: StudioView) {
  if (!requested) {
    let current: (QgisFrame & StudioView) | undefined
    try {
      current = await worker.preview(project.path, null)
    } catch (error) {
      if (projectError(error) !== 'STALE') throw error
    }
    if (current?.projectRevision === project.revision) return editableFrame(worker, current)
  }
  const layoutFrame = layouts.flatMap(layout => layout.frames).find(frame => frame.crs === project.crs && validExtent(frame.extent))
  const view = requested ?? (layoutFrame && viewFromExtent(layoutFrame.extent))
  const drawn = view ? await worker.render(view, project.revision) : await worker.renderDefault(project.revision)
  const refreshed = await worker.preview(project.path, null)
  return drawn.requestSeq === refreshed.requestSeq ? editableFrame(worker, refreshed) : null
}

function sameDraft(draft: QgisDraftRecovery, expected: QgisDraftIdentity): draft is QgisDraftRecovery & { available: true } {
  return draft.available && draft.revision === expected.revision && draft.lease === expected.lease
    && draft.projectDigest === expected.projectDigest
}

/** Run an owner operation against the live Session workspace and Studio service.
 * @param ctx - Owner invocation's Host context.
 * @param studio - Studio registry admitted for this invocation.
 * @param scope - Resolved Session workspace.
 * @param deployment - Canonical deployment root for previews.
 * @param request - Approved project or layout operation.
 * @param signal - Combined invocation and peer lifetime.
 * @returns Authorized project, list or layout data, or a path-free failure code.
 */
export async function runStudioProject(ctx: Context, studio: Studio, scope: WorkspaceFileScope, deployment: string,
  request: QgisProjectRequest, signal: AbortSignal): Promise<QgisProjectResult> {
  const { sessionId, workspaceRoot } = scope
  const session = ctx.get('sessions')?.get(sessionId)
  const workspace = relative(deployment, workspaceRoot)
  const live = () => !signal.aborted && ctx.get('gisQgisStudio') === studio && ctx.get('sessions')?.get(sessionId) === session
    && session?.header.cwd === workspaceRoot
  if (!live()) return { ok: false, code: 'UNAVAILABLE' }
  if (workspace === '..' || workspace.startsWith('..' + sep) || isAbsolute(workspace)) {
    return { ok: false, code: 'UNTRUSTED_WORKSPACE' }
  }
  if (request.action === 'list_projects' || request.action === 'open' || request.action === 'switch') {
    // Keep trust refusals structured across tool dispatch. The tool also checks direct calls.
    await studio.requireTrustedWorkspace(workspaceRoot)
    if (!live()) return { ok: false, code: 'STALE' }
  }
  const admitted = (path: string) => withPreviewFile(deployment, workspaceRoot, path, studioProjectMaxBytes, () => {
    signal.throwIfAborted()
    return Promise.resolve()
  })
  const publish = async (snapshot: StudioState, view?: StudioView): Promise<QgisProjectResult> => {
    const { state, lease, draftRecovery } = snapshot
    const { projectId, leaseGeneration, projectRevision } = lease
    const { path, title, dirty, sha256 } = state.project
    await admitted(path)
    if (!live()) return { ok: false, code: 'STALE' }
    const worker = studio.current(sessionId, workspaceRoot, lease)
    if (lease.projectRevision !== state.project.revision) return { ok: false, code: 'STALE' }
    const frame = await renderedFrame(worker, state, view).catch(() => null)
    if (!live() || studio.current(sessionId, workspaceRoot, lease) !== worker || worker.projectRevision !== projectRevision) {
      return { ok: false, code: 'STALE' }
    }
    return { ok: true, kind: 'project', frame, project: {
      path, title, dirty, sha256, projectId, leaseGeneration, projectRevision, draftRecovery, layers: layerMetadata(state.layers),
      layouts: state.layouts.map(({ layoutId, name }) => ({ layoutId, name })),
    } }
  }
  const entered = async (path: string) => {
    const snapshot = await studio.projectState(sessionId, workspaceRoot)
    return snapshot.state.project.path === path ? publish(snapshot) : { ok: false as const, code: 'STALE' as const }
  }
  if (request.action === 'list_projects') {
    const reply = await enterWorkspace(ctx, scope, { action: request.action }, signal)
    const parsed = projectList.safeParse(reply?.value)
    if (!live() || !parsed.success) return { ok: false, code: 'REFUSED' }
    const mode = await studio.modeA?.probe().catch(() => undefined)
    if (!live()) return { ok: false, code: 'STALE' }
    return mode?.available === false
      ? { ok: true, kind: 'projects', ...parsed.data, code: mode.code, fallbackMode: mode.fallbackMode }
      : { ok: true, kind: 'projects', ...parsed.data }
  }
  if (request.action === 'open') {
    await admitted(request.projectPath)
    if (!live() || !await enterWorkspace(ctx, scope, request, signal)) return { ok: false, code: 'REFUSED' }
    return entered(request.projectPath)
  }
  if (request.action === 'status') {
    let snapshot: StudioState
    try { snapshot = await studio.projectState(sessionId, workspaceRoot) } catch (error) {
      if (projectError(error) === 'NO_QGIS_PROJECT' && live()) {
        return { ok: true, kind: 'project', project: null, frame: null, code: 'NO_QGIS_PROJECT' }
      }
      throw error
    }
    return publish(snapshot)
  }
  if (!('guard' in request)) return { ok: false, code: 'INVALID_INPUT' }
  const { projectId, projectRevision, leaseGeneration } = request.guard
  const key = { sessionId, projectId, leaseGeneration }
  const worker = studio.current(sessionId, workspaceRoot, key)
  if (request.action === 'inspect_layout') {
    const { project } = await worker.inspect()
    await admitted(project.path)
    if (!live() || project.revision !== projectRevision) return { ok: false, code: 'STALE' }
    const result = await worker.interact(projectRevision, { action: 'inspect_layout', layoutId: request.layoutId })
    if (result.action !== 'inspect_layout') return { ok: false, code: 'UNAVAILABLE' }
    const layout = await worker.renderLayout(request.layoutId, projectRevision).catch(() => null)
    if (!live() || worker.projectRevision !== projectRevision || studio.current(sessionId, workspaceRoot, key) !== worker) {
      return { ok: false, code: 'STALE' }
    }
    return { ok: true, kind: 'layout', items: result.items, png: layout?.png.toString('base64') ?? null }
  }
  const snapshot = await studio.projectState(sessionId, workspaceRoot)
  const { path, revision } = snapshot.state.project
  await admitted(path)
  if (!live() || revision !== projectRevision || worker.projectRevision !== revision
    || studio.current(sessionId, workspaceRoot, key) !== worker) return { ok: false, code: 'STALE' }
  if (request.action === 'switch') {
    await admitted(request.projectPath)
    if (!live() || worker.projectRevision !== revision || !await enterWorkspace(ctx, scope, {
      action: 'switch', projectPath: request.projectPath, projectId, leaseGeneration, projectRevision,
    }, signal)) return { ok: false, code: 'REFUSED' }
    return entered(request.projectPath)
  }
  if (request.action === 'render_map') {
    if (!validExtent(request.extent) || request.extent.some(value => Math.abs(value) > 1e12)) {
      return { ok: false, code: 'INVALID_INPUT' }
    }
    return publish(snapshot, viewFromExtent(request.extent))
  }
  const current = await worker.preview(path, null).catch(() => undefined)
  if (!live() || worker.projectRevision !== revision) return { ok: false, code: 'STALE' }
  const view = current && { width: current.width, height: current.height, extent: current.extent }
  switch (request.action) {
    case 'save':
      return publish(await studio.save(key, revision), view)
    case 'recover_draft':
    case 'discard_draft':
      if (!sameDraft(snapshot.draftRecovery, request.draft)) return { ok: false, code: 'STALE' }
      if (request.action === 'discard_draft') return publish(await studio.discardDraft(key, request.draft, projectRevision), view)
      if (snapshot.draftRecovery.stale || snapshot.draftRecovery.projectDigest !== snapshot.state.project.sha256) {
        return { ok: false, code: 'DRAFT_STALE' }
      }
      return publish(await studio.recoverDraft(key, request.draft, view))
    case 'update_layout_item': {
      const { action, layoutId, itemId, changes } = request
      const result = await worker.interact(revision, { action, layoutId, itemId, changes })
      const updated = await studio.projectState(sessionId, workspaceRoot)
      if (updated.state.project.revision !== result.projectRevision) return { ok: false, code: 'STALE' }
      return publish(updated, view)
    }
    default:
      return { ok: false, code: 'INVALID_INPUT' }
  }
}
