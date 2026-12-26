/** Recover W2 task containers only when their private staging mount proves instance ownership. */
import { execFileSync } from 'node:child_process'
import { unlinkSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hostEnv, Refusal, trustedPython } from './common.ts'

type Engine = 'docker' | 'podman'
type Image = 'gis-oci-cpu' | 'gis-oci-saga' | 'sci'
type OciProbeResult = {
  engine: Engine
  enginePath: string | null
  engineArgs?: string[]
  daemonReady: boolean
  image: string
  imagePresent: boolean | null
  gdalProjReady: boolean | null
  reason: string | null
}

function ociEnv(): NodeJS.ProcessEnv {
  const host = hostEnv()
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TEMP', 'TMP', 'XDG_RUNTIME_DIR', 'LOCALAPPDATA', 'APPDATA']) {
    if (host[key]) env[key] = host[key]
  }
  return env
}

function runner(...args: string[]): unknown {
  const hardware = import.meta.resolve('@deepseek-ai/dsh-gis-sandbox-runner/hardware')
  const helper = fileURLToPath(new URL('../host/runner.py', hardware))
  return JSON.parse(execFileSync(trustedPython(), ['-I', '-B', helper, ...args], {
    env: ociEnv(), timeout: 45_000, killSignal: 'SIGKILL', maxBuffer: 16_384,
    windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }))
}

/** Probe a local engine with an offline container. A workspace fixes the binding for its execution and reaper.
 * @param engine - Explicit configured engine name.
 * @param image - Local GIS image profile to smoke-test.
 * @param workspace - Canonical launcher instance workspace, when one exists.
 * @param create - Only the initial launch may establish an instance binding.
 * @returns Private CLI prefix and observed daemon, image and GDAL/PROJ readiness with a sanitized reason on failure.
 */
export function probeContainers(engine: Engine, image: Image = 'gis-oci-cpu', workspace?: string, create = true): OciProbeResult {
  try {
    return runner(create ? '--oci-probe' : '--oci-refresh', engine, image, ...(workspace ? [workspace] : [])) as OciProbeResult
  } catch {
    const tag = image === 'sci' ? 'gis-oci-sci:v9' : image + ':v7'
    return { engine, enginePath: null, daemonReady: false, image: tag, imagePresent: null, gdalProjReady: null,
      reason: 'OCI_PROBE_FAILED' }
  }
}

function normalize(path: string) {
  return path.replaceAll('\\', '/').replace(/^(?:\/run\/desktop\/mnt\/host|\/host_mnt|\/mnt)\/([a-z])\//iu, '$1:/')
    .replace(/^[A-Z]:/u, drive => drive.toLowerCase())
}

/** Remove surviving containers on the instance's recorded CLI and connection after EOF cleanup.
 * @param engine - Configured engine name, which must match the recorded binding.
 * @param workspace - Canonical instance workspace.
 * @param run - Replaceable CLI adapter for offline tests.
 */
export function reap(engine: string, workspace: string, run?: (...args: string[]) => string): void {
  if (run) {
    reapWith(workspace, run)
    return
  }
  try {
    const binding = runner('--oci-binding', engine, workspace)
    if (!Array.isArray(binding) || !binding.every((arg): arg is string => typeof arg === 'string')) {
      throw new Refusal('CHECK_OCI_BINDING')
    }
    const [cli, ...prefix] = binding
    if (!cli || !isAbsolute(cli) || !prefix.length) throw new Refusal('CHECK_OCI_BINDING')
    const env = ociEnv()
    reapWith(workspace, (...args) => execFileSync(cli, [...prefix, ...args], { env, timeout: 15_000,
      killSignal: 'SIGKILL', maxBuffer: 2 ** 20, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))
    unlinkSync(join(dirname(workspace), '.oci-engine.json'))
  } catch (error) {
    if (error instanceof Refusal) throw error
    throw new Refusal('CHECK_OCI_CLEANUP')
  }
}

function reapWith(workspace: string, run: (...args: string[]) => string): void {
  const list = () => run('ps', '-a', '--filter', 'name=gis-task-', '--format', '{{.Names}}')
    .split(/\s+/u).filter(name => /^gis-task-[a-f0-9]{32}$/u.test(name))
  const root = normalize(workspace) + '/'
  for (const name of list()) {
    const details: unknown = JSON.parse(run('inspect', '--format', '{{json .Mounts}}', name))
    if (!Array.isArray(details)) throw new Refusal('CHECK_CONTAINER_MOUNTS')
    const app: unknown = details.find((mount: unknown) => mount && typeof mount === 'object'
      && 'Destination' in mount && mount.Destination === '/app')
    if (!app) continue
    if (typeof app !== 'object' || !('Source' in app) || typeof app.Source !== 'string') throw new Refusal('CHECK_CONTAINER_MOUNTS')
    const path = normalize(app.Source)
    if (path.startsWith(root) && !path.includes('/../') && path.endsWith('/.' + name + '/app')) {
      run('rm', '-f', '-v', name)
      if (list().includes(name)) throw new Refusal('CONTAINER_REMAINS')
    }
  }
}
