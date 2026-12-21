/** Optional desktop helper discovery and process ownership under one live handover. */
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import type { QgisStudio } from './index.ts'
import { ModeAGateway } from './mode-a-gateway.ts'
import { modeAHelpers, resolveModeA, type ModeAHelpers, type ModeAStatus } from './mode-a-probe.ts'
import type { LeaseKey, ProjectLease } from './project.ts'
import { isRegistryRoot } from './assets.ts'
import { StudioError } from './protocol.ts'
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

/** Check the prerequisites for a managed Xpra desktop without starting a display.
 * @param config - Trusted executable overrides.
 * @returns Xpra availability after a bounded version check and HTML5 asset discovery, with path-free Mode B fallback guidance.
 */
export async function probeModeA(config: ModeAConfig = {}): Promise<ModeAStatus> {
  return (await resolveModeA(modeAConfig.parse(config).helpers)).status
}

/** A launch retains ownership through process exit, including cancellation during startup. */
class Desktop {
  readonly ready = Promise.withResolvers<void>()
  readonly closed: Promise<void>
  readonly endpoint: string
  private readonly child
  private stopping = false

  constructor(readonly lease: ProjectLease, binding: ProjectBinding, args: readonly string[], directory: string,
    onExit: () => void) {
    const env = {
      PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: directory, TMPDIR: directory, QT_QPA_PLATFORM: 'xcb',
      XAUTHORITY: join(directory, 'Xauthority'), XDG_CONFIG_HOME: join(directory, 'config'),
      XDG_CACHE_HOME: join(directory, 'cache'), XDG_DATA_HOME: join(directory, 'data'),
      XDG_RUNTIME_DIR: join(directory, 'runtime'), XDG_STATE_HOME: join(directory, 'state'),
      QGIS_CUSTOM_CONFIG_PATH: join(directory, 'profile'), PROJ_NETWORK: 'OFF',
      OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1', GDAL_NUM_THREADS: '1',
    }
    this.endpoint = join(env.XDG_RUNTIME_DIR, 'desktop.sock')
    mkdirSync(env.XDG_RUNTIME_DIR, { mode: 0o700 })
    mkdirSync(env.QGIS_CUSTOM_CONFIG_PATH, { mode: 0o700 })
    this.child = spawn(binding.python, ['-I', '-B', join(import.meta.dirname, '../workers/mode_a.py'),
      binding.workspaceRoot, binding.projectPath, String(lease.privateCopyPath), ...args],
    { cwd: directory, env, detached: true, stdio: ['pipe', 'pipe', 'ignore'] })
    const fail = (cause?: unknown) => {
      this.ready.reject(new StudioError('MODE_A_FAILED', { cause }))
      this.stop()
    }
    const timer = setTimeout(fail, binding.timeoutMs)
    this.child.once('error', fail)
    this.child.stdin.on('error', fail)
    this.child.stdout.on('error', fail)
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.once('data', (line: string) => {
      if (line !== 'ready\n' || this.stopping) {
        fail()
        return
      }
      clearTimeout(timer)
      this.ready.resolve()
    })
    const exited = new Promise<void>((resolve, reject) => {
      this.child.once('close', () => {
        clearTimeout(timer)
        clearTimeout(this.killTimer)
        this.ready.reject(new StudioError('MODE_A_FAILED'))
        if (!this.stopping) console.warn('QGIS Studio desktop exited. Check the helpers and abort the handover.')
        this.stopping = true
        onExit()
        try { this.killGroup() } catch (cause) { reject(new StudioError('MODE_A_FAILED', { cause })) }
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
  async probe(): Promise<ModeAStatus> { return (await resolveModeA(this.config.helpers)).status }

  /** @param key - Current desktop generation from beginModeAHandover.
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
      if (!('args' in tools)) throw new StudioError('MODE_A_UNAVAILABLE', { cause: tools.status })
      let directory: string | undefined
      let desktop: Desktop
      try {
        directory = mkdtempSync(join(tmpdir(), 'qgis-a-'))
        desktop = new Desktop(lease, this.binding(sessionId), tools.args, directory, () => { this.gateway.revoke(sessionId) })
      } catch (cause) {
        if (directory) await rm(directory, { recursive: true, force: true })
        throw new StudioError('MODE_A_FAILED', { cause })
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
