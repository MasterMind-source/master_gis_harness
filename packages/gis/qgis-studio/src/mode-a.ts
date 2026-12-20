/** Optional desktop helper discovery and process ownership under one live handover. */
import { spawn } from 'node:child_process'
import { accessSync, constants, mkdirSync, mkdtempSync, statSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import type { QgisStudio } from './index.ts'
import { ModeAGateway } from './mode-a-gateway.ts'
import type { LeaseKey, ProjectLease } from './project.ts'
import { isRegistryRoot } from './assets.ts'
import { StudioError } from './protocol.ts'
import type { ProjectBinding } from './worker.ts'

const names = ['Xvfb', 'qgis', 'xpra', 'x11vnc', 'websockify'] as const
type Helper = typeof names[number]

/** The Host grants tool access only beneath explicitly configured roots. */
export const studioConfig = z.object({
  helpers: z.partialRecord(z.enum(names), z.string().refine(isAbsolute)).optional(),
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
  helpers?: Partial<Record<Helper, string | undefined>> | undefined
  /** Lifetime of a single-use desktop ticket in milliseconds, from 1 to 60000. */
  ticketTtlMs?: number | undefined
}

function executable(name: Helper, override?: string) {
  const paths = override ? [override] : (process.env.PATH ?? '').split(delimiter)
    .filter(isAbsolute).map(dir => join(dir, name))
  return paths.find((path) => {
    try {
      accessSync(path, constants.X_OK)
      return statSync(path).isFile()
    } catch {
      // Missing or inaccessible PATH entries are not launch candidates.
      return false
    }
  })
}

function resolveHelpers(config: ModeAConfig) {
  const find = (name: Helper) => executable(name, config.helpers?.[name])
  const paths = { Xvfb: find('Xvfb'), qgis: find('qgis'), xpra: find('xpra'),
    x11vnc: find('x11vnc'), websockify: find('websockify') }
  const { Xvfb, qgis, xpra, x11vnc, websockify } = paths
  if (Xvfb && qgis && xpra) {
    return { available: true, backend: 'xpra', missingHelpers: [], reason: null,
      args: [Xvfb, qgis, 'xpra', xpra] } as const
  }
  if (Xvfb && qgis && x11vnc && websockify) {
    return { available: true, backend: 'vnc', missingHelpers: [], reason: null,
      args: [Xvfb, qgis, 'vnc', x11vnc, websockify] } as const
  }
  const missingHelpers = names.filter(name => !paths[name] && (name === 'Xvfb' || name === 'qgis'
    || (!xpra && !(x11vnc && websockify))))
  return { available: false, backend: null, missingHelpers, reason: 'MISSING_HELPERS', args: [] } as const
}

interface ModeAStatus {
  available: boolean
  backend: 'xpra' | 'vnc' | null
  missingHelpers: readonly [] | Helper[]
  reason: 'MISSING_HELPERS' | null
}

/** Check for a complete desktop backend on the Host.
 * @param config - Trusted executable overrides. No subprocess is started.
 * @returns Helper readiness and missing alternatives, without local paths.
 */
export function probeModeA(config: ModeAConfig = {}): ModeAStatus {
  const { available, backend, missingHelpers, reason } = resolveHelpers(modeAConfig.parse(config))
  return { available, backend, missingHelpers, reason }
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
    this.endpoint = join(directory, 'desktop.sock')
    const env = {
      PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: directory, TMPDIR: directory, QT_QPA_PLATFORM: 'xcb',
      XAUTHORITY: join(directory, 'Xauthority'), XDG_CONFIG_HOME: join(directory, 'config'),
      XDG_CACHE_HOME: join(directory, 'cache'), XDG_DATA_HOME: join(directory, 'data'),
      XDG_RUNTIME_DIR: join(directory, 'runtime'), XDG_STATE_HOME: join(directory, 'state'),
      QGIS_CUSTOM_CONFIG_PATH: join(directory, 'profile'), PROJ_NETWORK: 'OFF',
      OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1', GDAL_NUM_THREADS: '1',
    }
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

/** Studio-owned desktop processes and their authenticated gateway. */
export class ModeAAdapter {
  private readonly desktops = new Map<string, Desktop>()
  private readonly config
  readonly gateway: ModeAGateway

  constructor(private readonly studio: Pick<QgisStudio, 'lease' | 'onLeaseChange'>,
    private readonly binding: (sessionId: string) => ProjectBinding, config: ModeAConfig) {
    this.config = modeAConfig.parse(config)
    this.gateway = new ModeAGateway(studio, this.config.ticketTtlMs)
    studio.onLeaseChange((lease) => {
      const desktop = this.desktops.get(lease.sessionId)
      if (desktop && (lease.mode !== 'mode_a' || desktop.lease.leaseGeneration !== lease.leaseGeneration
        || desktop.lease.projectId !== lease.projectId)) desktop.stop()
    })
  }

  /** @returns Current helper availability, independent of Mode B. */
  probe(): ModeAStatus { return probeModeA(this.config) }

  /** @param key - Current desktop generation from beginModeAHandover.
   * @returns The selected backend once the private helper socket is ready. Failure leaves handover ownership intact.
   */
  async start(key: LeaseKey): Promise<{ backend: 'xpra' | 'vnc' }> {
    const tools = resolveHelpers(this.config)
    if (!tools.available) {
      const { available, backend, missingHelpers, reason } = tools
      throw new StudioError('MODE_A_UNAVAILABLE', { cause: { available, backend, missingHelpers, reason } })
    }
    const { sessionId } = key
    const lease = this.studio.lease(sessionId)
    if (lease.mode !== 'mode_a' || !lease.privateCopyPath || key.projectId !== lease.projectId
      || key.leaseGeneration !== lease.leaseGeneration) throw new StudioError('STALE_LEASE')
    if (this.desktops.has(sessionId)) throw new StudioError('BUSY')
    let directory: string | undefined
    let desktop: Desktop
    try {
      directory = mkdtempSync(join(tmpdir(), 'qgis-a-'))
      desktop = new Desktop(lease, this.binding(sessionId), tools.args, directory, () => { this.gateway.revoke(sessionId) })
    } catch (cause) {
      if (directory) await rm(directory, { recursive: true, force: true })
      throw new StudioError('MODE_A_FAILED', { cause })
    }
    this.desktops.set(sessionId, desktop)
    void desktop.closed.then(() => { this.desktops.delete(sessionId) }, (error: unknown) => {
      console.error('QGIS Studio desktop cleanup failed. Check the private profile.', error)
    })
    try {
      await desktop.ready.promise
      this.gateway.attach(lease, desktop.endpoint, tools.backend)
      return { backend: tools.backend }
    } catch (error) {
      await this.stop(sessionId)
      throw error
    }
  }

  /** @param sessionId - Session leaving desktop mode.
   * @returns Completion after stream revocation, process exit and profile removal.
   */
  async stop(sessionId: string): Promise<void> {
    this.gateway.revoke(sessionId)
    const desktop = this.desktops.get(sessionId)
    desktop?.stop()
    await desktop?.closed
  }
}
