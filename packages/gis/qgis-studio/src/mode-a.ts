/** Optional desktop helper discovery and process ownership under one live handover. */
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import type { QgisStudio } from './index.ts'
import { ModeAGateway } from './mode-a-gateway.ts'
import { modeAHelpers, resolveModeA, type ModeAHelpers, type ModeAStatus } from './mode-a-probe.ts'
import type { LeaseKey, ProjectLease } from './project.ts'
import { isRegistryRoot } from './assets.ts'
import { StudioError, viewerUnavailable } from './protocol.ts'
import type { ProjectBinding } from './worker.ts'

/** The Host grants tool access only beneath explicitly configured roots. */
export const studioConfig = z.object({
  helpers: z.partialRecord(z.enum(modeAHelpers), z.string().refine(isAbsolute)).optional(),
  ticketTtlMs: z.int().min(1).max(60000).default(15000),
  trustedRoots: z.array(z.string().refine(path => isAbsolute(path) && resolve(path) === path)).default([]),
  registryRoot: z.string().refine(isRegistryRoot).optional(),
  python: z.string().refine(isAbsolute).default('/usr/bin/python3'),
  timeoutMs: z.int().positive().max(2147483647).default(15000),
}).strict().prefault({})

const modeAConfig = studioConfig.unwrap().pick({ helpers: true, ticketTtlMs: true })

/** Host overrides for desktop launch and ticket expiry. */
export interface ModeAConfig {
  /** Absolute paths overriding executable discovery for individual helpers. */
  helpers?: ModeAHelpers | undefined
  /** Lifetime of a single-use desktop ticket in milliseconds, from 1 to 60000. */
  ticketTtlMs?: number | undefined
}

/** Host prerequisites for the optional viewer and the suggested offscreen workflow when unavailable. */
export type ModeAViewerStatus = Extract<ModeAStatus, { available: true }>
  | (Extract<ModeAStatus, { available: false }> & typeof viewerUnavailable)

function viewerStatus(status: ModeAStatus): ModeAViewerStatus {
  return status.available ? status : { ...status, ...viewerUnavailable }
}

/** Check the prerequisites for a managed Xpra desktop without starting a display.
 * @param config - Trusted executable overrides.
 * @returns Xpra availability after a bounded version check and HTML5 asset discovery, with path-free Mode B fallback guidance.
 */
export async function probeModeA(config: ModeAConfig = {}): Promise<ModeAViewerStatus> {
  return viewerStatus((await resolveModeA(modeAConfig.parse(config).helpers)).status)
}

const launcher = join(import.meta.dirname, '../../sandbox-runner/host/desktop_isolation.py')

class IsolationUnavailable extends Error {
  readonly code = 'ISOLATION_UNAVAILABLE'

  constructor(cause?: unknown) {
    super('ISOLATION_UNAVAILABLE. Check Linux bubblewrap and user namespaces before starting Mode A. '
      + viewerUnavailable.guidance, { cause })
  }
}

/** A launch retains ownership through process exit, including cancellation during startup. */
class Desktop {
  readonly ready = Promise.withResolvers<void>()
  readonly closed: Promise<void>
  readonly endpoint: string
  private readonly child
  private stopping = false

  constructor(readonly lease: ProjectLease, binding: ProjectBinding, args: readonly string[], directory: string,
    private readonly revoke: () => void) {
    this.endpoint = join(directory, 'runtime', 'desktop.sock')
    this.child = spawn('/usr/bin/python3', ['-I', '-B', launcher, binding.python,
      binding.workspaceRoot, binding.projectPath, String(lease.privateCopyPath), ...args],
    { cwd: directory, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, detached: true, stdio: ['pipe', 'pipe', 'ignore'] })
    const fail = (error: Error) => {
      this.ready.reject(error)
      this.stop()
    }
    const timer = setTimeout(() => { fail(new StudioError('MODE_A_FAILED')) }, binding.timeoutMs)
    this.child.once('error', (cause) => { fail(new IsolationUnavailable(cause)) })
    this.child.stdin.on('error', (cause) => { fail(new StudioError('MODE_A_FAILED', { cause })) })
    this.child.stdout.on('error', (cause) => { fail(new StudioError('MODE_A_FAILED', { cause })) })
    this.child.stdout.setEncoding('utf8')
    let line = ''
    this.child.stdout.on('data', (chunk: string) => {
      if (this.stopping) return
      line += chunk
      if (line.length > 64) {
        fail(new StudioError('MODE_A_FAILED'))
        return
      }
      if (!line.includes('\n')) return
      if (line !== 'ready\n') {
        fail(line === 'ISOLATION_UNAVAILABLE\n' ? new IsolationUnavailable() : new StudioError('MODE_A_FAILED'))
        return
      }
      clearTimeout(timer)
      this.ready.resolve()
    })
    const exited = new Promise<void>((resolve, reject) => {
      // Descendants may still hold a pipe open when the launcher exits.
      this.child.once('exit', () => {
        clearTimeout(this.killTimer)
        if (!this.stopping) console.warn('QGIS Studio desktop exited. Check the helpers and abort the handover.')
        this.stopping = true
        this.revoke()
        try { this.killGroup() } catch (cause) { reject(new StudioError('MODE_A_FAILED', { cause })) }
      })
      this.child.once('close', () => {
        clearTimeout(timer)
        clearTimeout(this.killTimer)
        this.ready.reject(new IsolationUnavailable())
        resolve()
      })
    })
    this.closed = this.cleanup(exited, directory)
  }

  private async cleanup(exited: Promise<void>, directory: string) {
    try { await exited } finally { await rm(directory, { recursive: true, force: true }) }
  }

  private killTimer?: NodeJS.Timeout

  get running() { return !this.stopping }

  private killGroup() {
    const pid = this.child.pid
    if (pid === undefined) return
    try { process.kill(-pid, 'SIGKILL') } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error
    }
  }

  stop(): void {
    if (this.stopping) return
    this.stopping = true
    this.revoke()
    this.child.stdin.end()
    this.killTimer = setTimeout(() => {
      try { this.killGroup() } catch (error) { console.error('QGIS Studio desktop group cleanup failed', error) }
    }, 5000)
  }
}

interface DesktopLaunch {
  lease: ProjectLease
  started: PromiseWithResolvers<void>
  stopped: boolean
  desktop?: Desktop
}

/** Studio-owned desktop processes and their authenticated gateway. */
export class ModeAAdapter {
  private readonly launches = new Map<string, DesktopLaunch>()
  private readonly config
  readonly gateway: ModeAGateway

  constructor(private readonly studio: Pick<QgisStudio, 'lease' | 'onLeaseChange'>,
    private readonly binding: (sessionId: string) => ProjectBinding, config: ModeAConfig) {
    this.config = modeAConfig.parse(config)
    this.gateway = new ModeAGateway(studio, this.config.ticketTtlMs)
    studio.onLeaseChange((lease) => {
      const launch = this.launches.get(lease.sessionId)
      if (launch && (lease.mode !== 'mode_a' || launch.lease.leaseGeneration !== lease.leaseGeneration
        || launch.lease.projectId !== lease.projectId)) {
        launch.stopped = true
        launch.desktop?.stop()
      }
    })
  }

  /** @returns Current Xpra availability and fallback guidance, independent of Mode B. */
  async probe(): Promise<ModeAViewerStatus> { return viewerStatus((await resolveModeA(this.config.helpers)).status) }

  /** @param key - Current desktop generation from beginModeAHandover.
   * @throws An error with code ISOLATION_UNAVAILABLE if L1_BWRAP cannot start.
   * @returns Xpra once its private socket is ready. A launch failure leaves handover ownership intact.
   */
  async start(key: LeaseKey): Promise<{ backend: 'xpra' }> {
    const { sessionId } = key
    const lease = this.studio.lease(sessionId)
    if (lease.mode !== 'mode_a' || !lease.privateCopyPath || key.projectId !== lease.projectId
      || key.leaseGeneration !== lease.leaseGeneration) throw new StudioError('STALE_LEASE')
    if (this.launches.has(sessionId)) throw new StudioError('BUSY')
    const launch: DesktopLaunch = { lease, started: Promise.withResolvers<void>(), stopped: false }
    this.launches.set(sessionId, launch)
    try {
      const tools = await resolveModeA(this.config.helpers)
      if (launch.stopped) throw new StudioError('MODE_A_FAILED')
      if (!('args' in tools)) throw new StudioError('MODE_A_UNAVAILABLE', { cause: viewerStatus(tools.status) })
      let directory: string | undefined
      let desktop: Desktop
      try {
        directory = mkdtempSync(join(tmpdir(), 'qgis-a-'))
        desktop = new Desktop(lease, this.binding(sessionId), tools.args, directory, () => { this.gateway.revoke(sessionId) })
      } catch (cause) {
        if (directory) await rm(directory, { recursive: true, force: true })
        throw new IsolationUnavailable(cause)
      }
      launch.desktop = desktop
      void desktop.closed.then(() => { this.launches.delete(sessionId) }, (error: unknown) => {
        console.error('QGIS Studio desktop cleanup failed. Check the private profile.', error)
      })
      await desktop.ready.promise
      if (!desktop.running) throw new StudioError('MODE_A_FAILED')
      this.gateway.attach(lease, desktop.endpoint)
      return { backend: 'xpra' }
    } catch (error) {
      launch.desktop?.stop()
      await launch.desktop?.closed
      throw error
    } finally {
      if (!launch.desktop) this.launches.delete(sessionId)
      launch.started.resolve()
    }
  }

  /** @param sessionId - Session leaving desktop mode.
   * @returns Completion after stream revocation, process exit and profile removal.
   */
  async stop(sessionId: string): Promise<void> {
    this.gateway.revoke(sessionId)
    const launch = this.launches.get(sessionId)
    if (!launch) return
    launch.stopped = true
    launch.desktop?.stop()
    await launch.started.promise
    await launch.desktop?.closed
  }
}
