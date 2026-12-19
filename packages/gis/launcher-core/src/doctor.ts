/** Host prerequisites with replaceable command and storage probes. */
import { spawnSync } from 'node:child_process'
import { statfsSync } from 'node:fs'
import { probeHardwareProfile, type HardwareProbeHost, type HardwareProfile } from '@deepseek-ai/dsh-gis-sandbox-runner/hardware'
import { hostEnv } from './common.ts'
import { windowsTarget } from './credentials.ts'

const local: HardwareProbeHost & { node: string; free(path: string): number } = {
  os: process.platform, arch: process.arch, node: process.versions.node,
  free(path: string) {
    const stat = statfsSync(path)
    return stat.bavail * stat.bsize
  },
  run(command: string, ...args: string[]) {
    const result = spawnSync(command, args, { env: hostEnv(), windowsHide: true, encoding: 'utf8', timeout: 5000 })
    return result.status === 0 ? result.stdout.replaceAll('\0', '').trim() : null
  },
}

interface Diagnosis {
  os: NodeJS.Platform
  arch: NodeJS.Architecture
  node: string
  mode: 'native' | 'oci'
  freeBytes: number
  minBytes: number
  engines: { engine: string; installed: boolean; ready: boolean }[]
  wsl2: boolean | null
  checks: { name: string; ok: boolean; action: string }[]
  ready: boolean
  hardwareProfile: HardwareProfile
}

/** Diagnose prerequisites without reading a key or starting a VM.
 * @param mode - Native Linux isolation or local OCI.
 * @param root - Existing instance volume.
 * @param minBytes - Deployment disk requirement.
 * @param host - Injectable probe adapter.
 * @returns Independent readiness results and corrective actions.
 */
export function doctor(mode: 'native' | 'oci', root: string, minBytes: number, host = local): Diagnosis {
  const { os, arch, node } = host
  const windows = os === 'win32'
  const mac = os === 'darwin'
  const checks: Diagnosis['checks'] = []
  function check(name: string, ok: boolean, action: string) { checks.push({ name, ok, action: ok ? '' : action }) }
  const [major = 0, minor = 0] = node.split('.').map(Number)
  check('node', major > 24 || (major === 24 && minor >= 9), 'Install Node 24.9 or later.')
  check('platform', (windows || mac || os === 'linux') && ['x64', 'arm64'].includes(arch), 'Use Linux, Windows or macOS on x64 or arm64.')
  const freeBytes = host.free(root)
  check('disk', freeBytes >= minBytes, 'Free space on the instance volume before launch.')
  const available = (cmd: string, ...args: string[]) => host.run(cmd, ...args) !== null
  const keyring = windows ? available('powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
    "if (!(Test-Path (Join-Path $env:LOCALAPPDATA 'gis-launcher-core\\deepseek.xml'))) {exit 1}")
    || host.run('cmdkey.exe', '/list:' + windowsTarget)?.split(/\r?\n/u).some(line => line.trimEnd().endsWith('LegacyGeneric:target=' + windowsTarget)) === true
    : mac ? available('security', 'default-keychain') : available('which', 'secret-tool')
      && available('gdbus', 'call', '--session', '--dest', 'org.freedesktop.secrets', '--object-path',
        '/org/freedesktop/secrets', '--method', 'org.freedesktop.Secret.Service.ReadAlias', 'default')
  check('keyring', keyring, windows ? 'Use an interactive login and add gis-launcher-core/deepseek in Windows Credential Manager or provision the current user DPAPI credential with PowerShell.'
    : mac ? 'Unlock the login Keychain.' : 'Install libsecret tools and unlock the desktop keyring, or authorize headless memory access.')
  check('python', available(windows ? 'python.exe' : os === 'linux' ? '/usr/bin/python3' : 'python3',
    '-I', '-B', '-c', 'import sqlite3,sys; sys.exit(sys.version_info < (3,13))'),
  'Install host Python 3.13+ with SQLite for W2 verification and sandbox control.')
  const engines = (['docker', 'podman'] as const).map((engine) => {
    const installed = available(engine, '--version')
    const format = engine === 'docker' ? '{{.OSType}}' : '{{.Host.Os}}'
    const ready = installed && host.run(engine, 'info', '--format', format) === 'linux'
    return { engine, installed, ready }
  })
  const wsl2 = windows ? /\b2\s*$/mu.test(host.run('wsl.exe', '--list', '--verbose') ?? '') : null
  if (mode === 'native') {
    check('bwrap', os === 'linux' && available('/usr/bin/bwrap', '--version'),
      'Use OCI on Windows or macOS. On Linux install bubblewrap and enable user namespaces.')
    check('gdal', os === 'linux' && available('/usr/bin/python3', '-I', '-B', '-c',
      "from osgeo import gdal; gdal.UseExceptions(); ds = gdal.GetDriverByName('MEM').Create('', 1, 1); ds.GetRasterBand(1).Fill(1)"),
    'Install the GDAL Python bindings and raster drivers for /usr/bin/python3.')
  } else {
    const ready = engines.some(row => row.ready)
    check('engine', engines.some(row => row.installed), 'Install Docker Desktop or Podman and add its CLI to PATH.')
    if (windows && !ready) check('wsl2', Boolean(wsl2), 'Run wsl --install, enable virtualization and set WSL version 2, or start a Linux VM.')
    check('vm', ready, windows || mac ? 'Start Docker Desktop in Linux mode or run podman machine start.'
      : 'Start a local Docker or Podman engine and check user access.')
  }
  const configuredEngine = process.env.GIS_OCI_ENGINE
  const engine = configuredEngine === 'docker' || configuredEngine === 'podman' ? configuredEngine
    : engines.find(row => row.ready)?.engine ?? 'docker'
  const hardwareProfile = probeHardwareProfile({ mode: mode === 'native' ? 'L1_BWRAP' : 'L1_OCI', engine },
    host === local ? undefined : host)
  return { os, arch, node, mode, freeBytes, minBytes, engines, wsl2, checks, ready: checks.every(row => row.ok), hardwareProfile }
}
