/** Host prerequisites with replaceable command and storage probes. */
import { spawnSync } from 'node:child_process'
import { statfsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join } from 'node:path'
import { probeHardwareProfile, probeHostResources, type HardwareProbeHost, type HardwareProfile } from '@deepseek-ai/dsh-gis-sandbox-runner/hardware'
import { hostEnv, Refusal, trustedPython } from './common.ts'
import { probeContainers } from './containers.ts'
import type { CredentialStatus } from './credentials.ts'

type Engine = Parameters<typeof probeContainers>[0]
type OciProbe = ReturnType<typeof probeContainers>
type Facts = {
  platform: NodeJS.Platform
  mode: 'native' | 'oci'
  engine: Engine
  packs: readonly string[] | undefined
  coreReady: boolean
  cpuRuntimeReady: boolean
  nativeSandboxReady: boolean
  qgisReady: boolean
  qgisExtrasReady: boolean
  gpuReady: boolean
  oci: OciProbe | undefined
  authoringAuthorized: boolean | undefined
  credential: CredentialStatus | undefined
}
type Capability = {
  status: 'ready' | 'degraded' | 'blocked'
  affectedPacks: string[]
  affectedTools: string[]
  reason: { code: string; message: string }
  remediation: string
}
type Readiness = {
  schemaVersion: 2
  mode: Facts['mode']
  engine: Engine
  packs?: string[]
  ready: boolean
  degraded: boolean
  capabilities: Record<'core_vector_table' | 'qgis_cartography' | 'geoai_cpu' | 'geoai_gpu' | 'oci_sandbox' | 'dev_authoring', Capability>
  credential?: Pick<CredentialStatus, 'status' | 'backend'>
}
type DoctorOptions = {
  engine?: Engine
  packs?: readonly string[]
  workspace?: string
  authoringAuthorized?: boolean
  forLaunch?: boolean
  probe?: typeof probeContainers
  credential?: CredentialStatus | undefined
}

type MatrixModule = {
  ociReady(engine: Engine, probe: OciProbe | undefined): boolean
  ociCapability(engine: Engine, mode: Facts['mode'], probe: OciProbe | undefined): Capability
  capabilityMatrix(facts: Facts): Readiness
  boundedProjection<R extends object>(required: R): R
}

// The source and bundled launcher both sit one directory below the launcher package.
function matrix(): MatrixModule {
  return createRequire(import.meta.url)(join(import.meta.dirname, '../../../../scripts/gis-doctor/matrix.mjs')) as MatrixModule
}

type DoctorHost = HardwareProbeHost & { node: string; free(path: string): number; python?(): string }

const local: DoctorHost = {
  os: process.platform, arch: process.arch, node: process.versions.node, resources: probeHostResources,
  free(path: string) {
    const stat = statfsSync(path)
    return stat.bavail * stat.bsize
  },
  run(command: string, ...args: string[]) {
    const result = spawnSync(command, args, { env: hostEnv(), windowsHide: true, encoding: 'utf8', timeout: 5000 })
    return result.status === 0 ? result.stdout.replaceAll('\0', '').trim() : null
  },
}

interface Detail {
  os: NodeJS.Platform
  arch: NodeJS.Architecture
  node: string
  freeBytes: number
  minBytes: number
  engines: { engine: string; installed: boolean; ready: boolean; remediation: Remediation[] }[]
  wsl2: boolean | null
  checks: { name: string; ok: boolean; required: boolean; action: string; remediation: Remediation[] }[]
  hardwareProfile: Omit<HardwareProfile, 'gpuLeases'>
}
type Diagnosis = Readiness & {
  observedAt: number
  profiles: { name: 'gis-core'; ready: boolean; degraded: boolean }[]
} & Detail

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

/** Measure hardware within the selected deployment. The caller projects the reportable fields.
 * @param mode - Native Linux isolation or local OCI.
 * @param engine - Explicit OCI engine selection.
 * @param oci - CPU sandbox evidence for that engine.
 * @param probeGpu - Whether to check GPU passthrough after the CPU probe succeeds.
 * @param host - Host command adapter.
 * @returns Host inventory and sandbox smoke-test results.
 */
export function doctorHardware(mode: Facts['mode'], engine: Engine, oci: OciProbe | undefined, probeGpu: boolean,
  host = local): HardwareProfile {
  const ociCommand = probeGpu && oci?.enginePath && oci.engineArgs?.length && matrix().ociReady(engine, oci)
    ? [oci.enginePath, ...oci.engineArgs] : null
  return probeHardwareProfile({
    mode: mode === 'native' ? 'L1_BWRAP' : 'L1_OCI', engine,
    ...!ociCommand ? { gpuLeases: { busyGpuUuids: [], quarantinedGpuUuids: [], exclusiveReadyGpuUuids: [] } } : {},
  }, {
    ...host, ociCommand,
    ...(ociCommand && process.platform === 'win32' ? { hostPython: trustedPython() } : {}),
  })
}

/** Diagnose prerequisites without reading a key or starting a VM.
 * @param mode - Native Linux isolation or local OCI.
 * @param root - Existing instance volume.
 * @param minBytes - Deployment disk requirement.
 * @param host - Injectable probe adapter.
 * @param memory - Explicit Linux opt-in to credentials held in memory.
 * @param options - Engine, pack selection, and instance-bound OCI probe inputs.
 * @returns Bounded readiness and host diagnostics. A launch check refuses unavailable required OCI before DSH spawns.
 */
export function doctor(mode: 'native' | 'oci', root: string, minBytes: number, host = local, memory = false,
  options: DoctorOptions = {}): Diagnosis {
  const { os, arch, node } = host
  const windows = os === 'win32'
  const mac = os === 'darwin'
  const linux = os === 'linux'
  const readinessMatrix = matrix()
  const engine = options.engine ?? (process.env.GIS_OCI_ENGINE === 'podman' ? 'podman' : 'docker')
  if (options.forLaunch && mode === 'native' && !linux) throw new Refusal('USE_OCI')
  const probe = options.probe ?? probeContainers
  const oci = mode === 'oci' ? probe(engine, 'gis-oci-cpu', options.workspace, options.forLaunch === true) : undefined
  const sandboxReady = readinessMatrix.ociReady(engine, oci)
  if (options.forLaunch && mode === 'oci' && !sandboxReady) {
    throw new Refusal(readinessMatrix.ociCapability(engine, mode, oci).reason.code)
  }
  const checks: Detail['checks'] = []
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
    const keyring = windows ? options.credential?.backend === 'credential-manager' && options.credential.status === 'configured'
      : mac ? available('security', 'default-keychain') : available('which', 'secret-tool')
        && available('gdbus', 'call', '--session', '--dest', 'org.freedesktop.secrets', '--object-path',
          '/org/freedesktop/secrets', '--method', 'org.freedesktop.Secret.Service.ReadAlias', 'default')
    check('keyring', keyring, windows ? 'Sign in interactively and check the generic gis-launcher-core/deepseek entry in Windows Credential Manager. Legacy DPAPI XML users must re-enter the key there.'
      : mac ? 'Unlock the login Keychain.' : 'Install libsecret tools and unlock the desktop keyring, or authorize headless memory access.',
    windows ? { 'Credential Manager': 'control.exe /name Microsoft.CredentialManager' } : mac ? { Keychain: 'security unlock-keychain' }
      : linuxInstall('libsecret', 'libsecret-tools'))
  }
  let python: string | undefined
  try { python = host.python ? host.python() : trustedPython() }
  catch (error) {
    if (!(error instanceof Refusal)) throw error
  }
  check('python', python !== undefined && available(python,
    '-I', '-B', '-S', '-c', 'import sqlite3,sys; sys.exit(sys.version_info < (3,13))'),
  'Install Python 3.13+ with SQLite and check GIS_LAUNCHER_PYTHON and its SHA-256 pin.', windows
    ? { winget: 'winget install --id Python.Python.3.13 --exact' } : mac ? { Homebrew: 'brew install python' } : linuxInstall('python3'))
  const engines = (['docker', 'podman'] as const).map((name) => {
    const installed = name === engine && Boolean(oci?.enginePath) || available(name, '--version')
    const ready = name === engine && sandboxReady
    return { engine: name, installed, ready, remediation: ready ? [] : fixes(os, engineFix(os, name, installed)) }
  })
  const wsl2 = windows ? /\b2\s*$/mu.test(host.run('wsl.exe', '--list', '--verbose') ?? '') : null
  if (mode === 'native') {
    const installOci = engineFix(os, 'docker', false)
    check('bwrap', linux && available('/usr/bin/bwrap', '--version'),
      'Use OCI on Windows or macOS. On Linux install bubblewrap and enable user namespaces.', linux ? linuxInstall('bubblewrap') : installOci)
    check('gdal', linux && available('/usr/bin/python3', '-I', '-B', '-c',
      'from osgeo import gdal, ogr, osr; gdal.UseExceptions(); osr.UseExceptions(); '
      + "ds = gdal.GetDriverByName('MEM').Create('', 1, 1); ds.GetRasterBand(1).Fill(1); "
      + 'assert ogr.GetDriverCount() > 0; osr.SpatialReference().ImportFromEPSG(4326)'),
    'Install the GDAL Python bindings, vector and raster drivers, and the PROJ database for the native worker.', linux ? linuxInstall('python3-gdal') : installOci)
  } else {
    const selected = engines.find(row => row.engine === engine)
    const installed = selected?.installed === true
    check('engine', installed, 'Install the selected Docker or Podman engine and add its CLI to PATH.', engineFix(os, engine, false))
    if (windows && !oci?.daemonReady) check('wsl2', Boolean(wsl2), 'Run wsl --install, enable virtualization and set WSL version 2, or start a Linux VM.',
      { WSL2: 'wsl --install' }, false)
    check('vm', oci?.daemonReady === true, windows || mac ? 'Start the selected engine in Linux container mode.'
      : 'Start the selected local OCI engine and check user access.', engineFix(os, engine, installed))
    check('oci-worker', sandboxReady, 'Stage the approved CPU image and verify GDAL and PROJ in its sandbox.', {})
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
  const probeGpu = options.packs === undefined || options.packs.includes('gis-pack-geoai-dev')
  const hardware = doctorHardware(mode, engine, oci, probeGpu, host)
  const qgisReady = linux && mode === 'native' && hardware.sandbox.bwrap
    && /^QGIS [34]\./u.test(host.run('/usr/bin/bwrap',
      '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--cap-drop', 'ALL',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin',
      '--setenv', 'QT_QPA_PLATFORM', 'offscreen', '--setenv', 'HOME', '/tmp', '--chdir', '/tmp',
      '--', '/usr/bin/qgis_process', '--version') ?? '')
  const cpuRuntimeReady = mode === 'oci' ? sandboxReady : checks.some(row => row.name === 'gdal' && row.ok)
  const readiness = readinessMatrix.capabilityMatrix({
    platform: os, mode, engine, packs: options.packs, cpuRuntimeReady, coreReady: checks.every(row => !row.required || row.ok),
    nativeSandboxReady: hardware.sandbox.bwrap, qgisReady,
    qgisExtrasReady: checks.filter(row => row.name === 'xpra' || row.name === 'xpra-html5').every(row => row.ok),
    gpuReady: hardware.backends.cuda.runnableInSandbox, oci,
    authoringAuthorized: options.authoringAuthorized, credential: options.credential,
  })
  const { cpu, ram, sandbox, backends } = hardware
  const facts = (backend: HardwareProfile['backends']['cpu']): HardwareProfile['backends']['cpu'] => ({
    detected: backend.detected, runnableInSandbox: backend.runnableInSandbox, isolationTier: backend.isolationTier,
    ...(backend.reason ? { reason: backend.reason } : {}), devices: [], runnableDevices: [],
  })
  const hardwareProfile = { cpu: { ...cpu, platform: os, arch }, ram,
    sandbox: { ...sandbox, oci: sandboxReady }, backends: {
      cpu: mode === 'oci' ? {
        detected: true, runnableInSandbox: sandboxReady, isolationTier: sandboxReady ? 'cpu_only' as const : 'unavailable' as const,
        ...!sandboxReady ? { reason: readiness.capabilities.oci_sandbox.reason.message } : {},
        devices: [], runnableDevices: [],
      } : facts(backends.cpu),
      cuda: facts(backends.cuda), rocm: facts(backends.rocm), mps: facts(backends.mps),
    } }
  const degraded = readiness.degraded || checks.some(row => !row.required && !row.ok)
  return readinessMatrix.boundedProjection({ ...readiness, degraded, observedAt: Date.now(),
    profiles: [{ name: 'gis-core' as const, ready: readiness.ready, degraded }],
    os, arch, node, freeBytes, minBytes, engines, wsl2, checks, hardwareProfile,
  })
}
