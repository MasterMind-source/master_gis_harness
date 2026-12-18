/** Recover W2 task containers only when their private staging mount proves instance ownership. */
import { execFileSync } from 'node:child_process'
import { hostEnv, Refusal } from './common.ts'

function normalize(path: string) {
  return path.replaceAll('\\', '/').replace(/^(?:\/run\/desktop\/mnt\/host|\/host_mnt|\/mnt)\/([a-z])\//iu, '$1:/')
    .replace(/^[A-Z]:/u, drive => drive.toLowerCase())
}

/** Check for survivors after the runner's normal EOF cleanup.
 * @param engine - Configured local CLI.
 * @param workspace - Canonical instance workspace.
 * @param run - Replaceable CLI adapter for offline tests.
 */
export function reap(engine: string, workspace: string, run = (...args: string[]) =>
  execFileSync(engine, args, { env: hostEnv(), timeout: 15_000, windowsHide: true, encoding: 'utf8', stdio: 'pipe' })): void {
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
