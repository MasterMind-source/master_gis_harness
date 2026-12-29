/** Session-owned project lifetimes. Only trusted Host code can supply an approved project binding. */
import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { z } from 'zod'
import { StudioError, draftGuard, wire, type DraftRecovery, type FrameKey } from './protocol.ts'
import { Project, type LeaseKey, type ProjectLease } from './project.ts'
import type { ModeBWorker, ProjectBinding } from './worker.ts'
import { type ModeAAdapter, studioConfig, type ModeAConfig } from './mode-a.ts'
import type { ModeAHost } from './mode-a-gateway.ts'
import { InputDesktop } from './computer-use-executor.ts'
import { ComputerUseHost } from './computer-use-host.ts'
import { DesktopCalls, handoverTool } from './tool.ts'
import { approvedProject, workspaceProjects } from './workspace.ts'

export type * from './computer-use-protocol.ts'
export type { ComputerUseExecution, ComputerUseExecutor } from './computer-use-host.ts'
export { probeModeA, type ModeAConfig, type ModeAViewerStatus } from './mode-a.ts'
export type { ModeAStatus } from './mode-a-probe.ts'
export { modeAViewer, type ModeAHost, type ModeAPeer } from './mode-a-gateway.ts'
export type { LeaseKey, ProjectLease } from './project.ts'

export { ModeBWorker, type ProjectBinding } from './worker.ts'
export { resolveQgisAssets, qgisAssetBindings, qgisLayoutRevisionWorker, type XmlAssetMetadata, type XmlAssetReference } from './assets.ts'
export { layoutRevisionSchema, validateLayoutRevision, type LayoutRevision, type LayoutRevisionOperation } from './layout-revision.ts'
export { StudioError, type DraftRecovery, type FrameKey } from './protocol.ts'

/** Primary GIS extension slot. */
export const name = 'gis-qgis-studio'
/** The Host supplies runtime paths and trusted workspaces. */
export const inject = ['tools']
/** Host settings for tool-authorized projects and optional desktop streaming. */
export interface Config extends ModeAConfig {
  /** Canonical absolute roots for reviewed Session workspaces. No tool opens by default. */
  trustedRoots?: string[] | undefined
  /** Absolute interpreter with PyQGIS, defaulting to /usr/bin/python3. */
  python?: string | undefined
  /** Worker request deadline in milliseconds, defaulting to 15000. */
  timeoutMs?: number | undefined
  /** Canonical root of the approved GIS asset registry. */
  registryRoot?: string | undefined
}

/** Tool opens require an explicit deployment grant for reviewed workspaces. */
export const Config = studioConfig

/** Cartography access to a project already opened by the Host. */
export interface QgisLayoutBridge {
  /** Require a live Studio project in the caller's workspace.
   * @param sessionId - Authenticated Session.
   * @param root - Current Session workspace.
   * @returns The same worker that renders the preview.
   */
  current(sessionId: string, root: string): ModeBWorker
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Project registry shared by cartography tools and preview selection verification. */
    gisQgisStudio: QgisStudio
    /** Cartography access to the current Studio project. */
    gisQgisLayoutBridge: QgisLayoutBridge
  }
}

/** The Host owns approval and file access. Each Session has at most one live project. */
export class QgisStudio {
  private readonly projects = new Map<string, Project>()
  private readonly listeners = new Set<(lease: ProjectLease) => void>()
  private readonly revisions = new Map<string, number>()
  private readonly generations = new Map<string, number>()
  private readonly switching = new Map<string, { cancelled: boolean; settled: PromiseWithResolvers<void> }>()
  private readonly trustedRoots: readonly string[]
  private disposed = false

  /** Optional desktop adapter. Handover alone never launches the editor. */
  readonly modeA: ModeAAdapter

  /** Authenticated desktop tool dispatch for Web profiles. */
  readonly desktop: DesktopCalls

  /** Exclusive controller leases and per-action approval for the active Mode A desktops. */
  readonly computerUse: ComputerUseHost

  private readonly disposeInput: () => void

  constructor({ trustedRoots = [], helpers, ticketTtlMs }: ModeAConfig & Pick<Config, 'trustedRoots'> = {}, ctx?: Context) {
    this.trustedRoots = [...trustedRoots]
    this.desktop = new DesktopCalls(ctx)
    const desktop = new InputDesktop(this, sessionId => this.project(sessionId).binding, { helpers, ticketTtlMs })
    this.modeA = desktop
    this.computerUse = new ComputerUseHost(this)
    const unregister = this.computerUse.registerExecutor(execution => desktop.execute(execution))
    this.disposeInput = () => { unregister(); desktop.dispose() }
  }

  /** Require a canonical workspace inside the deployment's approved roots before listing projects, checking status or opening a project.
   * @param root - Workspace from the authenticated Session.
   * @returns Completion after canonical workspace verification. Rejects with UNTRUSTED_WORKSPACE otherwise.
   */
  async requireTrustedWorkspace(root: string): Promise<void> {
    if (!isAbsolute(root) || !this.trustedRoots.some((base) => {
      const part = relative(base, root)
      return part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part)
    })) throw new StudioError('UNTRUSTED_WORKSPACE')
    const canonical = await realpath(root).catch((cause: unknown) => {
      throw new StudioError('UNTRUSTED_WORKSPACE', { cause })
    })
    if (canonical !== root) throw new StudioError('UNTRUSTED_WORKSPACE')
  }

  /** Reserve the Session and inspect its approved project.
   * @param sessionId - Authenticated Session.
   * @param binding - Approved file and trusted style and template documents.
   * @returns The initialized Qt worker. Failure closes the child and releases the slot.
   */
  async open(sessionId: string, binding: ProjectBinding): Promise<ModeBWorker> {
    if (this.disposed) throw new StudioError('CLOSED')
    if (this.projects.has(sessionId) || this.switching.has(sessionId)) throw new StudioError('BUSY')
    return this.openProject(sessionId, binding)
  }

  private async openProject(sessionId: string, binding: ProjectBinding) {
    const project = new Project(sessionId, { ...binding,
      initialRevision: Math.max(binding.initialRevision, this.revisions.get(sessionId) ?? 0) }, (lease) => {
      for (const listener of [...this.listeners]) {
        try { listener(lease) } catch (error) { console.warn('QGIS Studio lease listener failed', error) }
      }
    }, () => this.modeA.stop(sessionId), this.generations.get(sessionId) ?? 1, this.computerUse)
    this.projects.set(sessionId, project)
    try {
      return await project.open()
    } catch (error) {
      await this.release(sessionId, project)
      throw error
    }
  }

  private project(sessionId: string) {
    const project = this.projects.get(sessionId)
    if (!project || this.disposed) throw new StudioError('CLOSED')
    return project
  }

  private keyed(key: LeaseKey) {
    const project = this.projects.get(key.sessionId)
    if (!project || this.disposed) throw new StudioError('STALE_LEASE')
    project.checkLease(key)
    return project
  }

  /** Discover eligible QGIS files in the workspace without opening them.
   * @param root - Authorized workspace from the caller's Session.
   * @returns Sorted workspace-relative paths and whether the scan reached its entry or result limit.
   */
  listProjects(root: string): Promise<{ projects: string[]; truncated: boolean }> { return workspaceProjects(root) }

  /** Replace the active Mode B project within the same Session workspace.
   * @param key - Lease of the outgoing project.
   * @param binding - Approved target project in the same Session workspace.
   * @returns The new project's state after the old Qt process has exited.
   */
  async switchProject(key: LeaseKey, binding: ProjectBinding): Promise<{
    state: z.output<typeof wire.snapshot>
    draftRecovery: DraftRecovery
    lease: ProjectLease
  }> {
    const { sessionId } = key
    if (this.switching.has(sessionId)) throw new StudioError('BUSY')
    const outgoing = this.keyed(key)
    if (outgoing.binding.workspaceRoot !== binding.workspaceRoot) throw new StudioError('STALE_LEASE')
    const transition = { cancelled: false, settled: Promise.withResolvers<void>() }
    const checkTransition = () => {
      if (transition.cancelled || this.disposed) throw new StudioError('CLOSED')
    }
    this.switching.set(sessionId, transition)
    try {
      await approvedProject(binding.workspaceRoot, binding.projectPath)
      checkTransition()
      const stopped = outgoing.retire(key)
      try {
        await stopped
      } finally {
        this.forget(sessionId, outgoing)
      }
      checkTransition()
      await this.openProject(sessionId, binding)
      checkTransition()
      return await this.project(sessionId).state()
    } finally {
      this.switching.delete(sessionId)
      transition.settled.resolve()
    }
  }

  /** Require the workspace that owns the open project.
   * @param sessionId - Authenticated Session.
   * @param root - Current Session workspace.
   * @param key - Optional lease of an existing project viewer.
   * @returns The bound worker. A workspace change requires another grant.
   */
  current(sessionId: string, root: string, key?: LeaseKey): ModeBWorker {
    if (key && key.sessionId !== sessionId) throw new StudioError('STALE_LEASE')
    const project = key ? this.keyed(key) : this.project(sessionId)
    if (project.binding.workspaceRoot !== root) throw new StudioError('CLOSED')
    return project.worker
  }

  /** Read the current desktop lease without changing its generation.
   * @param sessionId - Authenticated Session.
   * @returns Live metadata for checking a ticket before every desktop connection.
   */
  lease(sessionId: string): ProjectLease { return this.project(sessionId).lease }

  /** Read the live Mode B state for a Session that still owns the workspace.
   * @param sessionId - Authenticated Session with an open Mode B project.
   * @param root - Authorized workspace from the Session.
   * @returns Project state, the current lease and metadata for the recovery prompt.
   */
  projectState(sessionId: string, root: string): Promise<{
    state: z.output<typeof wire.snapshot>
    draftRecovery: DraftRecovery
    lease: ProjectLease
  }> {
    this.current(sessionId, root)
    return this.project(sessionId).state()
  }

  /** Restore a persisted draft into a clean Mode B project whose saved digest still matches.
   * @param key - Currently open Mode B project.
   * @param guard - Optional identity from the last recovery prompt.
   * @param view - Canvas view or default extent.
   * @returns The recovered state and its rendered canvas.
   */
  recoverDraft(key: LeaseKey, guard: z.input<typeof draftGuard> = {}, view?: z.input<typeof wire.view>): Promise<{
    state: z.output<typeof wire.snapshot>
    lease: ProjectLease
    preview: FrameKey & Omit<z.output<typeof wire.frame>, 'png'> & { png: Buffer }
    draftRecovery: { readonly available: false }
  }> {
    const project = this.keyed(key)
    return project.recoverDraft(key, draftGuard.parse(guard), view === undefined ? undefined : wire.view.parse(view))
  }

  /** Remove the persisted draft and reload the saved project if live edits are present.
   * @param key - Currently open Mode B project.
   * @param draft - Exact digest, revision and lease of the checkpoint to remove.
   * @param projectRevision - Live revision seen by the caller.
   * @returns The saved project state. A stale request rejects before changing the worker or checkpoint.
   */
  discardDraft(key: LeaseKey, draft: { projectDigest: string; revision: number; lease: number }, projectRevision: number): Promise<{
    state: z.output<typeof wire.snapshot>
    lease: ProjectLease
    draftRecovery: { readonly available: false }
  }> { return this.keyed(key).discardDraft(key, draft, projectRevision) }

  /** Publish live Mode B edits atomically and clear their persisted draft after a successful save.
   * @param key - Currently open Mode B project.
   * @param revision - Optional project revision being saved.
   * @returns The clean project state and saved file digest.
   */
  save(key: LeaseKey, revision?: number): Promise<{
    state: z.output<typeof wire.snapshot>
    lease: ProjectLease
    draftRecovery: { readonly available: false }
    newSha256: string
  }> { return this.keyed(key).save(key, revision) }

  /** Observe lease transitions across all open projects.
   * @param listener - Synchronous revocation observer. Invalidate tickets whenever mode leaves mode_a.
   * @returns Listener disposer for the adapter's lifetime.
   */
  onLeaseChange(listener: (lease: ProjectLease) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Suspend preview edits and stage a private desktop copy.
   * @param sessionId - Authenticated Session with a clean preview.
   * @returns The Host-only private path and desktop lease.
   */
  async beginModeAHandover(sessionId: string): Promise<ProjectLease> { return this.project(sessionId).begin() }

  /** Publish the desktop copy if the approved base still matches.
   * @param key - Session, project and generation from the stopped desktop editor.
   * @returns Reloaded Mode B revision and saved SHA-256 digest.
   */
  async commitModeAHandover(key: LeaseKey): Promise<ProjectLease & { newSha256: string }> {
    this.computerUse.checkPublish(key)
    return this.project(key.sessionId).commit(key)
  }

  /** Discard the private copy and resume the preview.
   * @param key - Session, project and generation to discard.
   * @returns Mode B metadata after checking the original file.
   */
  async abortModeAHandover(key: LeaseKey): Promise<ProjectLease> { return this.project(key.sessionId).abort(key) }

  /** Check feature identity against the live project and workspace.
   * @param sessionId - Owning Session.
   * @param root - Authorized workspace.
   * @param selection - Desktop v1 feature identity.
   * @returns Project file identity after live verification.
   */
  async verifySelection(sessionId: string, root: string, selection: unknown): Promise<{ path: string; sha256: string }> {
    const worker = this.current(sessionId, root)
    const file = await worker.verifySelection(selection)
    if (worker !== this.current(sessionId, root)) throw new StudioError('STALE')
    return file
  }

  /** Release the project and advance the revision for the next open.
   * @param sessionId - Session releasing its project.
   * @returns Completion after the old process and its private directories are gone.
   */
  async close(sessionId: string): Promise<void> {
    const switching = this.switching.get(sessionId)
    if (switching) {
      switching.cancelled = true
      await switching.settled.promise
    }
    const project = this.projects.get(sessionId)
    if (!project) return
    await this.release(sessionId, project)
  }

  private async release(sessionId: string, project: Project) {
    try { await project.close() } finally { this.forget(sessionId, project) }
  }

  private forget(sessionId: string, project: Project) {
    if (this.projects.get(sessionId) === project) {
      this.revisions.set(sessionId, project.worker.projectRevision + 1)
      this.generations.set(sessionId, Math.max(this.generations.get(sessionId) ?? 1, project.generation + 1))
      this.projects.delete(sessionId)
    }
  }

  /** Stop admitting projects and close all active workers.
   * @returns Completion after all Sessions stop and new opens are disabled. */
  async dispose(): Promise<void> {
    this.disposed = true
    const sessions = new Set([...this.projects.keys(), ...this.switching.keys()])
    const results = await Promise.allSettled([...sessions].map(key => this.close(key)))
    this.disposeInput()
    this.listeners.clear()
    const errors = results.filter(result => result.status === 'rejected').map((result): unknown => result.reason)
    if (errors.length) throw new AggregateError(errors, 'QGIS Studio cleanup failed')
  }
}

/** @param ctx - Host plugin lifetime.
 * @param config - Trusted workspaces, PyQGIS runtime and optional desktop settings.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const settings = Config.parse(config)
  const { python, timeoutMs, registryRoot } = settings
  const studio = new QgisStudio(settings, ctx)
  ctx.inject(['webServer', 'connection'], (host) => {
    // The optional services are declared by this injection only on Web profiles.
    const { webServer, connection } = host as Context & ModeAHost
    host.effect(() => studio.modeA.gateway.register({ webServer, connection }), 'QGIS Studio desktop WebSocket')
  })
  ctx.provide('gisQgisStudio', studio)
  ctx.effect(() => ctx.tools.register(handoverTool(studio, { python, timeoutMs, registryRoot })))
  ctx.on('session/disposed', (session) => {
    void studio.close(session.id).catch(() => {
      ctx.logger.warn('QGIS Studio could not clean up the closed Session. Check the worker and private directory.')
    })
  })
  ctx.effect(() => () => studio.dispose(), 'close QGIS Studio projects')
}
