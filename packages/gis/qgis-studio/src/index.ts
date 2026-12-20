/** Session-owned project lifetimes. Only trusted Host code can supply an approved project binding. */
import type { Context } from '@deepseek-ai/cordis'
import { StudioError } from './protocol.ts'
import { Project, type LeaseKey, type ProjectLease } from './project.ts'
import type { ModeBWorker, ProjectBinding } from './worker.ts'
import { ModeAAdapter, studioConfig, type ModeAConfig } from './mode-a.ts'
import type { ModeAHost } from './mode-a-gateway.ts'
import { DesktopCalls, handoverTool } from './tool.ts'

export { probeModeA, type ModeAConfig } from './mode-a.ts'
export { modeAViewer, type ModeAHost, type ModeAPeer } from './mode-a-gateway.ts'
export type { LeaseKey, ProjectLease } from './project.ts'

export { ModeBWorker, type ProjectBinding } from './worker.ts'
export { resolveQgisAssets, qgisAssetBindings, type XmlAssetMetadata, type XmlAssetReference } from './assets.ts'
export { StudioError, type FrameKey } from './protocol.ts'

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
  private disposed = false

  /** Optional desktop adapter. Handover alone never launches the editor. */
  readonly modeA: ModeAAdapter

  /** Authenticated desktop tool dispatch for Web profiles. */
  readonly desktop: DesktopCalls

  constructor(config: ModeAConfig = {}, ctx?: Context) {
    this.desktop = new DesktopCalls(ctx)
    this.modeA = new ModeAAdapter(this, sessionId => this.project(sessionId).binding, config)
  }

  /** Reserve the Session and inspect its approved project.
   * @param sessionId - Authenticated Session.
   * @param binding - Approved file and trusted style and template documents.
   * @returns The initialized Qt worker. Failure closes the child and releases the slot.
   */
  async open(sessionId: string, binding: ProjectBinding): Promise<ModeBWorker> {
    if (this.disposed) throw new StudioError('CLOSED')
    if (this.projects.has(sessionId)) throw new StudioError('BUSY')
    const project = new Project(sessionId, { ...binding,
      initialRevision: Math.max(binding.initialRevision, this.revisions.get(sessionId) ?? 0) }, (lease) => {
      for (const listener of [...this.listeners]) {
        try { listener(lease) } catch (error) { console.warn('QGIS Studio lease listener failed', error) }
      }
    }, () => this.modeA.stop(sessionId))
    this.projects.set(sessionId, project)
    try {
      return await project.open()
    } catch (error) {
      if (this.projects.get(sessionId) === project) await this.close(sessionId)
      throw error
    }
  }

  private project(sessionId: string) {
    const project = this.projects.get(sessionId)
    if (!project || this.disposed) throw new StudioError('CLOSED')
    return project
  }

  /** Require the workspace that owns the open project.
   * @param sessionId - Authenticated Session.
   * @param root - Current Session workspace.
   * @returns The bound worker. A workspace change requires another grant.
   */
  current(sessionId: string, root: string): ModeBWorker {
    const project = this.project(sessionId)
    if (project.binding.workspaceRoot !== root) throw new StudioError('CLOSED')
    return project.worker
  }

  /** Read the current desktop lease without changing its generation.
   * @param sessionId - Authenticated Session.
   * @returns Live metadata for checking a ticket before every desktop connection.
   */
  lease(sessionId: string): ProjectLease { return this.project(sessionId).lease }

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
  async commitModeAHandover(key: LeaseKey): Promise<ProjectLease & { newSha256: string }> { return this.project(key.sessionId).commit(key) }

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
    const project = this.projects.get(sessionId)
    if (!project) return
    try { await project.close() } finally {
      if (this.projects.get(sessionId) === project) {
        this.revisions.set(sessionId, project.worker.projectRevision + 1)
        this.projects.delete(sessionId)
      }
    }
  }

  /** Stop admitting projects and close all active workers.
   * @returns Completion after all Sessions stop and new opens are disabled. */
  async dispose(): Promise<void> {
    this.disposed = true
    const results = await Promise.allSettled([...this.projects.keys()].map(key => this.close(key)))
    this.listeners.clear()
    const errors = results.filter(result => result.status === 'rejected').map((result): unknown => result.reason)
    if (errors.length) throw new AggregateError(errors, 'QGIS Studio cleanup failed')
  }
}

/** @param ctx - Host plugin lifetime.
 * @param config - Trusted workspaces, PyQGIS runtime and optional desktop settings.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const { trustedRoots, python, timeoutMs, registryRoot, ...desktop } = Config.parse(config)
  const studio = new QgisStudio(desktop, ctx)
  ctx.inject(['webServer', 'connection'], (host) => {
    // The optional services are declared by this injection only on Web profiles.
    const { webServer, connection } = host as Context & ModeAHost
    host.effect(() => studio.modeA.gateway.register({ webServer, connection }), 'QGIS Studio desktop WebSocket')
  })
  ctx.provide('gisQgisStudio', studio)
  ctx.effect(() => ctx.tools.register(handoverTool(studio, { trustedRoots, python, timeoutMs, registryRoot })))
  ctx.on('session/disposed', (session) => {
    void studio.close(session.id).catch(() => {
      ctx.logger.warn('QGIS Studio could not clean up the closed Session. Check the worker and private directory.')
    })
  })
  ctx.effect(() => () => studio.dispose(), 'close QGIS Studio projects')
}
