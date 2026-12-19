/** Own DSH readiness, process lifetime and a metadata-only instance log. */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { resourceBrokerPath } from '@deepseek-ai/dsh-gis-sandbox-runner/hardware'
import { hostEnv, privateDir, Refusal } from './common.ts'
import { reap } from './containers.ts'
import type { settings } from './instances.ts'

type Launch = {
  dir: string
  bin: string
  config: ReturnType<typeof settings>
  overlay: { patch: string; digest: string }
  url: string
  session: { token: string; revoke(): Promise<void> }
  graceMs: number
  readyMs: number
}

function group(pid: number, signal: NodeJS.Signals | 0) {
  try { return process.kill(-pid, signal) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    return false
  }
}

async function terminate(child: ChildProcess, exit: Promise<void>, graceMs: number) {
  const pid = child.pid
  if (!pid) return
  const windows = process.platform === 'win32'
  if (child.exitCode === null && child.signalCode === null) {
    child.stdin?.end()
    await Promise.race([exit, delay(graceMs, undefined, { ref: false })])
  }
  if (windows) {
    if (child.exitCode === null && child.signalCode === null) {
      execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { env: hostEnv(), windowsHide: true, timeout: 10_000, stdio: 'ignore' })
    }
  } else if (group(pid, 0)) group(pid, 'SIGKILL')
  await Promise.race([exit, delay(5000, undefined, { ref: false }).then(() => { throw new Refusal('PROCESS_REMAINS') })])
  if (!windows) {
    for (let i = 0; i < 100 && group(pid, 0); i++) await delay(20)
    if (group(pid, 0)) throw new Refusal('PROCESS_GROUP_REMAINS')
  }
}

/** Only accept a complete DSH readiness line. Arbitrary stdout and stderr never enter the archive.
 * @param launch - Trusted paths and ephemeral session grant.
 * @returns Readiness, idempotent stop, and unexpected-exit notification.
 */
export function supervise(launch: Launch): {
  ready: Promise<{ url: string; token: string }>
  exit: Promise<void>
  stop: () => Promise<void>
} {
  const { dir, config, overlay, session } = launch
  const home = join(dir, 'home')
  const logs = join(dir, 'logs')
  for (const path of [home, logs, join(dir, 'workspace')]) privateDir(path)
  const workspace = realpathSync(join(dir, 'workspace'))
  const id = randomUUID()
  const patch = join(dir, id + '.yml')
  const started = new Date().toISOString()
  const events = ['starting']
  const { GIS_ASSET_ROOT, GIS_ASSET_IMPORT_ROOT } = process.env
  const env = {
    ...hostEnv(), DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', GIS_WORKSPACE_ROOT: workspace,
    GIS_ASSET_ROOT, GIS_ASSET_IMPORT_ROOT, GIS_RESOURCE_BROKER_DB: resourceBrokerPath(),
    GIS_SANDBOX_MODE: config.mode === 'oci' ? 'L1_OCI' : 'L1_BWRAP', GIS_OCI_ENGINE: config.engine,
    GIS_SESSION_TOKEN: session.token, DEEPSEEK_BASE_URL: launch.url,
    ...(process.platform === 'darwin' ? { GIS_HOST_PYTHON: 'python3' } : {}),
  }
  const bridge = new URL(import.meta.url.endsWith('.ts') ? './bridge.ts' : './bridge.js', import.meta.url).href
  const args = ['--import', bridge, launch.bin, '--profile', 'gis-core', '--patch', patch,
    '--host', '127.0.0.1', '--port', '0', '--no-open']
  const child = (() => {
    try {
      writeFileSync(patch, overlay.patch + '\n- id: llm-deepseek\n  config:\n    apiKeyEnv: GIS_SESSION_TOKEN\n',
        { mode: 0o600, flag: 'wx' })
      return spawn(process.execPath, args, { env, cwd: workspace, windowsHide: true,
        detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'ignore'] })
    } catch (error) {
      rmSync(patch, { force: true })
      throw error
    }
  })()
  child.stdin.on('error', () => { events.push('control-closed') })
  const exit = new Promise<void>((resolve) => {
    child.once('exit', () => { resolve() })
    child.once('error', () => { if (!child.pid) resolve() })
  })
  const lines = createInterface({ input: child.stdout })
  const ready = new Promise<{ url: string; token: string }>((resolve, reject) => {
    let reported = false
    const timer = setTimeout(() => { reject(new Refusal('DSH_TIMEOUT')) }, launch.readyMs)
    void exit.then(() => {
      clearTimeout(timer)
      reject(new Refusal('DSH_EXITED'))
    })
    lines.on('line', (line) => {
      const match = /^dsh web: (http:\/\/127\.0\.0\.1:(\d{1,5}))\/\?token=([A-Za-z0-9_-]+)$/u.exec(line)
      if (!match?.[1] || !match[3] || Number(match[2]) < 1 || Number(match[2]) > 65535 || reported) return
      reported = true
      clearTimeout(timer)
      events.push('ready')
      resolve({ url: match[1], token: match[3] })
    })
  })
  async function cleanup() {
    const failures: string[] = []
    const results = await Promise.allSettled([session.revoke(), terminate(child, exit, launch.graceMs)])
    if (results.some(row => row.status === 'rejected')) failures.push('process-or-session')
    lines.close()
    child.stdout.destroy()
    child.stdin.destroy()
    if (config.mode === 'oci') {
      try { reap(config.engine, workspace) }
      catch { failures.push('oci') }
    }
    try { rmSync(patch, { force: true }) }
    catch { failures.push('patch') }
    events.push(failures.length ? 'cleanup-failed' : 'stopped')
    writeFileSync(join(logs, id + '.json'), JSON.stringify({ started, ended: new Date().toISOString(), events,
      index: overlay.digest, mode: config.mode, exit: child.exitCode, signal: child.signalCode, failures }) + '\n',
    { mode: 0o600, flag: 'wx' })
    if (failures.length) throw new Refusal('CHECK_CLEANUP_LOG')
  }
  let stopping: Promise<void> | undefined
  return { ready, exit, stop: () => stopping ??= cleanup() }
}
