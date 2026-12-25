/** Host prerequisites with replaceable command and storage probes. */
import { spawnSync } from 'node:child_process'
import { statfsSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { probeHardwareProfile, type HardwareProbeHost, type HardwareProfile } from '@deepseek-ai/dsh-gis-sandbox-runner/hardware'
import { hostEnv, Refusal, trustedPython } from './common.ts'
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
  engines: { engine: string; installed: boolean; ready: boolean; remediation: Remediation[] }[]
  wsl2: boolean | null
  checks: { name: string; ok: boolean; required: boolean; action: string; remediation: Remediation[] }[]
  ready: boolean
  degraded: boolean
  hardwareProfile: HardwareProfile
}

type Remediation = { platform: NodeJS.Platform; label: string; command: string }

function fixes(platform: NodeJS.Platform, commands: Record<string, string>): Remediation[] {
  return Object.entries(commands).map(([label, command]) => ({ platform, label, command }))
}

function linuxInstall(fedora: string, debian = fedora) {
  return { Fedora: 'sudo dnf install ' + fedora, 'Debian / Ubuntu': 'sudo apt install ' + debian }
}

function engineFix(os: NodeJS.Platform, engine: 'docker' | 'podman', installed: boolean): Record<string, string> {
  if (engine === 'podman') {
    if (os === 'linux') return installed ? { Podman: 'podman info' } : linuxInstall('podman')
    const command = installed ? 'podman machine start' : os === 'darwin'
      ? 'brew install podman' : 'winget install --id RedHat.Podman --exact'
    return { Podman: command, 'Create Linux VM': 'podman machine init' }
  }
  if (os === 'linux') return installed ? { Docker: 'sudo systemctl start docker' } : linuxInstall('moby-engine', 'docker.io')
  const install = os === 'darwin' ? 'brew install --cask docker' : 'winget install --id Docker.DockerDesktop --exact'
  const start = os === 'darwin' ? 'open -a Docker' : 'docker desktop start'
  return { 'Docker Desktop': installed ? start : install }
}

/** Diagnose prerequisites without reading a key or starting a VM.
 * @param mode - Native Linux isolation or local OCI.
 * @param root - Existing instance volume.
 * @param minBytes - Deployment disk requirement.
 * @param host - Injectable probe adapter.
 * @param memory - Explicit Linux opt-in to credentials held in memory.
 * @returns Required readiness, optional degradation and host-specific commands. The native worker and host CLI checks
 * use separate search paths. Instance snapshots retain only readiness.
 */
export function doctor(mode: 'native' | 'oci', root: string, minBytes: number, host = local, memory = false): Diagnosis {
  const { os, arch, node } = host
  const windows = os === 'win32'
  const mac = os === 'darwin'
  const linux = os === 'linux'
  const checks: Diagnosis['checks'] = []
  function check(name: string, ok: boolean, action: string, commands: Record<string, string>, required = true) {
    checks.push({ name, ok, required, action: ok ? '' : action, remediation: ok ? [] : fixes(os, commands) })
  }
  const [major = 0, minor = 0] = node.split('.').map(Number)
  check('node', major > 24 || (major === 24 && minor >= 9), 'Install Node 24.9 or later.', windows
    ? { winget: 'winget install --id OpenJS.NodeJS.LTS --exact' } : mac ? { Homebrew: 'brew install node@24' } : { nvm: 'nvm install 24' })
  check('platform', (windows || mac || linux) && ['x64', 'arm64'].includes(arch), 'Use Linux, Windows or macOS on x64 or arm64.',
    { 'Inspect architecture': windows ? '(Get-CimInstance Win32_OperatingSystem).OSArchitecture' : 'uname -sm' })
  const freeBytes = host.free(root)
  check('disk', freeBytes >= minBytes, 'Free space on the instance volume before launch.',
    { 'Inspect available space': windows ? 'Get-Volume' : 'df -h' })
  const available = (cmd: string, ...args: string[]) => host.run(cmd, ...args) !== null
  if (!linux || !memory) {
    const keyring = windows ? available('powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
      "if (!(Test-Path (Join-Path $env:LOCALAPPDATA 'gis-launcher-core\\deepseek.xml'))) {exit 1}")
      || host.run('cmdkey.exe', '/list:' + windowsTarget)?.split(/\r?\n/u).some(line => line.trimEnd().endsWith('LegacyGeneric:target=' + windowsTarget)) === true
      : mac ? available('security', 'default-keychain') : available('which', 'secret-tool')
        && available('gdbus', 'call', '--session', '--dest', 'org.freedesktop.secrets', '--object-path',
          '/org/freedesktop/secrets', '--method', 'org.freedesktop.Secret.Service.ReadAlias', 'default')
    check('keyring', keyring, windows ? 'Use an interactive login and add gis-launcher-core/deepseek in Windows Credential Manager or provision the current user DPAPI credential with PowerShell.'
      : mac ? 'Unlock the login Keychain.' : 'Install libsecret tools and unlock the desktop keyring, or authorize headless memory access.',
    windows ? { 'Credential Manager': 'control.exe /name Microsoft.CredentialManager' } : mac ? { Keychain: 'security unlock-keychain' }
      : linuxInstall('libsecret', 'libsecret-tools'))
  }
  let python: string | undefined
  try { python = trustedPython() }
  catch (error) {
    if (!(error instanceof Refusal)) throw error
  }
  check('python', python !== undefined && available(python,
    '-I', '-B', '-S', '-c', 'import sqlite3,sys; sys.exit(sys.version_info < (3,13))'),
  'Install Python 3.13+ with SQLite and check GIS_LAUNCHER_PYTHON and its SHA-256 pin.', windows
    ? { winget: 'winget install --id Python.Python.3.13 --exact' } : mac ? { Homebrew: 'brew install python' } : linuxInstall('python3'))
  const engines = (['docker', 'podman'] as const).map((engine) => {
    const installed = available(engine, '--version')
    const format = engine === 'docker' ? '{{.OSType}}' : '{{.Host.Os}}'
    const ready = installed && host.run(engine, 'info', '--format', format) === 'linux'
    return { engine, installed, ready, remediation: ready ? [] : fixes(os, engineFix(os, engine, installed)) }
  })
  const wsl2 = windows ? /\b2\s*$/mu.test(host.run('wsl.exe', '--list', '--verbose') ?? '') : null
  if (mode === 'native') {
    const installOci = engineFix(os, 'docker', false)
    check('bwrap', linux && available('/usr/bin/bwrap', '--version'),
      'Use OCI on Windows or macOS. On Linux install bubblewrap and enable user namespaces.', linux ? linuxInstall('bubblewrap') : installOci)
    check('gdal', linux && available('/usr/bin/python3', '-I', '-B', '-c',
      "from osgeo import gdal; gdal.UseExceptions(); ds = gdal.GetDriverByName('MEM').Create('', 1, 1); ds.GetRasterBand(1).Fill(1)"),
    'Install the GDAL Python bindings and raster drivers for /usr/bin/python3.', linux ? linuxInstall('python3-gdal') : installOci)
  } else {
    const ready = engines.some(row => row.ready)
    check('engine', engines.some(row => row.installed), 'Install Docker Desktop or Podman and add its CLI to PATH.', engineFix(os, 'docker', false))
    if (windows && !ready) check('wsl2', Boolean(wsl2), 'Run wsl --install, enable virtualization and set WSL version 2, or start a Linux VM.',
      { WSL2: 'wsl --install' })
    const preferred = engines.find(row => row.installed)
    check('vm', ready, windows || mac ? 'Start Docker Desktop in Linux mode or run podman machine start.'
      : 'Start a local Docker or Podman engine and check user access.', engineFix(os, preferred?.engine ?? 'docker', Boolean(preferred)))
  }
  if (linux) {
    const xpra = host.run('which', 'xpra')
    const share = join(xpra && isAbsolute(xpra) ? dirname(dirname(xpra)) : '/usr', 'share')
    check('xpra', available('xpra', '--version'), 'Install Xpra to enable interactive QGIS viewing.', linuxInstall('xpra'), false)
    check('xpra-html5', ['xpra/www', 'xpra-html5', 'xpra-html5/www'].some(path => ['index.html', 'js/Client.js'].every(asset =>
      available('/usr/bin/test', '-r', join(share, path, asset)))), 'Install the Xpra HTML5 client for browser viewing.', linuxInstall('xpra-html5'), false)
  }
  check('gdal_translate', available('gdal_translate', '--version'),
    'Install gdal_translate on the host PATH for manual raster conversion. '
      + 'QGIS gdal:cliprasterbyextent needs it on the worker PATH (/usr/bin:/bin).',
    windows ? { 'Conda (PowerShell)': 'conda install -c conda-forge gdal' }
      : mac ? { Homebrew: 'brew install gdal' } : linuxInstall('gdal', 'gdal-bin'), false)
  if (mode === 'native' && linux) {
    check('worker.gdal_translate', ['/usr/bin', '/bin'].some(path => available(path + '/gdal_translate', '--version')),
      'Install gdal_translate on the native QGIS worker PATH (/usr/bin:/bin) to enable gdal:cliprasterbyextent.',
      linuxInstall('gdal', 'gdal-bin'), false)
  }
  const configuredEngine = process.env.GIS_OCI_ENGINE
  const engine = configuredEngine === 'docker' || configuredEngine === 'podman' ? configuredEngine
    : engines.find(row => row.ready)?.engine ?? 'docker'
  const hardwareProfile = probeHardwareProfile({ mode: mode === 'native' ? 'L1_BWRAP' : 'L1_OCI', engine },
    host === local ? undefined : host)
  return { os, arch, node, mode, freeBytes, minBytes, engines, wsl2, checks,
    ready: checks.every(row => !row.required || row.ok), degraded: checks.some(row => !row.required && !row.ok), hardwareProfile }
}
