/** Host prerequisites with replaceable command and storage probes. */
import { spawnSync } from 'node:child_process'
import { statfsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { BlockList } from 'node:net'
import { networkInterfaces } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  probeHardwareProfile, probeHostResources, readResourceBrokerSummary,
  type HardwareProbeHost, type HardwareProfile, type ResourceBrokerSummary,
} from '@deepseek-ai/dsh-gis-sandbox-runner/hardware'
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
  broker: BrokerHealth
}
type BrokerHealth = Pick<ResourceBrokerSummary, 'status' | 'active' | 'quarantined' | 'availableRamMiB' | 'lockedRamMiB' | 'totalRamMiB'>
  & { stale: number | null; orphaned: number | null }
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
  broker: BrokerHealth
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
  checkpoint?(ociProbeCleanupFailure?: string): void
}

type MatrixModule = {
  ociReady(engine: Engine, probe: OciProbe | undefined): boolean
  ociCapability(engine: Engine, mode: Facts['mode'], probe: OciProbe | undefined): Capability
  capabilityMatrix(facts: Facts): Readiness
  projectBrokerSummary(summary: ResourceBrokerSummary): BrokerHealth
  boundedProjection<R extends object>(required: R): R
}

// The source and bundled launcher both sit one directory below the launcher package.
function matrix(): MatrixModule {
  return createRequire(import.meta.url)(join(import.meta.dirname, '../../../../scripts/gis-doctor/matrix.mjs')) as MatrixModule
}

type DoctorHost = HardwareProbeHost & {
  node: string
  free(path: string): number
  python?(): string
  interfaces?: typeof networkInterfaces
}

const local: DoctorHost = {
  os: process.platform, arch: process.arch, node: process.versions.node, resources: probeHostResources,
  interfaces: networkInterfaces,
  free(path: string) {
    const stat = statfsSync(path)
    return stat.bavail * stat.bsize
  },
  run(command: string, ...args: string[]) {
    const result = spawnSync(command, args, { env: hostEnv(), windowsHide: true, encoding: 'utf8', timeout: 5000,
      killSignal: 'SIGKILL' })
    return result.status === 0 ? result.stdout.replaceAll('\0', '').trim() : null
  },
}

type BrokerCapacity = { cpuThreads: number; ramMiB: number }
type DoctorHint =
  | { code: 'FAKE_IP_PROXY_DETECTED' }
  | { code: 'RESOURCE_BROKER_CAPACITY'; available: BrokerCapacity; total: BrokerCapacity; staleLeases: number }
  | { code: 'RESOURCE_BROKER_INSPECTION_UNAVAILABLE' }

interface Detail {
  os: NodeJS.Platform
  arch: NodeJS.Architecture
  node: string
  freeBytes: number
  minBytes: number
  engines: { engine: string; installed: boolean; ready: boolean; remediation: Remediation[] }[]
  wsl2: boolean | null
  checks: { name: string; ok: boolean; required: boolean; action: string; remediation: Remediation[] }[]
  hints?: DoctorHint[]
  hardwareProfile: Omit<HardwareProfile, 'gpuLeases'>
  qgis: {
    backgroundRender: 'ready' | 'unavailable' | 'not-probed'
    modeAViewer: 'prerequisites-met' | 'unavailable' | 'not-probed'
  }
}
type Diagnosis = Readiness & {
  observedAt: number
  profiles: { name: 'gis-core'; ready: boolean; degraded: boolean }[]
} & Detail

type Remediation = { platform: NodeJS.Platform; label: string; command: string }

function suspectedFakeIp(interfaces: DoctorHost['interfaces']) {
  if (!interfaces) return false
  const synthetic = new BlockList()
  synthetic.addSubnet('198.18.0.0', 15)
  let localInterfaces: ReturnType<typeof networkInterfaces>
  try {
    localInterfaces = interfaces()
  } catch (_error) {
    // Enumeration may be unavailable on the host. Without local addresses there is no proxy evidence.
    return false
  }
  return Object.values(localInterfaces).some(rows => rows?.some(({ address, family }) =>
    synthetic.check(address, family === 'IPv4' ? 'ipv4' : 'ipv6')))
}

function brokerPython(host: DoctorHost) {
  if (process.platform !== 'win32' || host.hostPython !== undefined) return host.hostPython
  try {
    return trustedPython()
  } catch (error) {
    if (!(error instanceof Refusal)) throw error
    // An empty interpreter lets the reader distinguish absent storage from an unreadable ledger.
    return ''
  }
}

function brokerHint(summary: ResourceBrokerSummary, broker: BrokerHealth): DoctorHint | undefined {
  if (summary.status === 'read_error') return { code: 'RESOURCE_BROKER_INSPECTION_UNAVAILABLE' }
  if (summary.status === 'uninitialized') return undefined
  return { code: 'RESOURCE_BROKER_CAPACITY',
    available: { cpuThreads: summary.availableCpuThreads, ramMiB: summary.availableRamMiB },
    total: { cpuThreads: summary.totalCpuThreads, ramMiB: summary.totalRamMiB },
    staleLeases: (broker.stale ?? 0) + (broker.orphaned ?? 0) }
}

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

function probeQgisRender(host: DoctorHost) {
  return host.run('/usr/bin/bwrap',
    '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--proc', '/proc', '--dev', '/dev', '--size', '67108864', '--tmpfs', '/tmp', '--clearenv',
    '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'QT_QPA_PLATFORM', 'offscreen', '--setenv', 'HOME', '/tmp',
    '--remount-ro', '/', '--chdir', '/tmp', '--', '/usr/bin/python3', '-I', '-B', '-c',
    `from qgis.PyQt.QtCore import QSize
from qgis.PyQt.QtGui import QColor
from qgis.core import (QgsApplication, QgsFeature, QgsGeometry, QgsMapRendererSequentialJob,
                       QgsMapSettings, QgsRectangle, QgsVectorLayer)
QgsApplication.setPrefixPath('/usr', True)
app = QgsApplication([], False)
app.initQgis()
layer = QgsVectorLayer('Point?crs=EPSG:4326', 'probe', 'memory')
assert layer.isValid()
feature = QgsFeature()
feature.setGeometry(QgsGeometry.fromWkt('POINT(0 0)'))
assert layer.dataProvider().addFeatures([feature])[0]
layer.updateExtents()
layer.renderer().symbol().setColor(QColor('black'))
settings = QgsMapSettings()
settings.setLayers([layer])
settings.setDestinationCrs(layer.crs())
settings.setExtent(QgsRectangle(-1, -1, 1, 1))
settings.setOutputSize(QSize(32, 32))
settings.setBackgroundColor(QColor('white'))
job = QgsMapRendererSequentialJob(settings)
job.start()
job.waitForFinished()
image = job.renderedImage()
assert image.size() == QSize(32, 32) and not job.errors()
assert image.pixelColor(16, 16) != QColor('white')
print('gis-pyqgis-render-ok')`) === 'gis-pyqgis-render-ok'
}

const directGpuCreate = `
import os, sys
sys.path.insert(0, sys.argv[1])
from gpu_device import GPU_IMAGE, Nvidia, device_uuid, devices

cli, *args = sys.argv[2:]
if GPU_IMAGE not in args:
    sys.exit(1)
position = next(i for i, arg in enumerate(args) if arg.startswith("--gpus=device=GPU-"))
uuid = args[position].removeprefix("--gpus=device=")
nvml = Nvidia(uuid, identify=lambda selected: device_uuid(selected, discover=lambda: ()))
os.execv(cli, [cli, *args[:position], *devices(nvml), *args[position + 1:]])
`

/** Measure hardware within the selected deployment. The caller projects the reportable fields.
 * @param mode - Native Linux isolation or local OCI.
 * @param engine - Explicit OCI engine selection.
 * @param oci - CPU sandbox evidence for that engine.
 * @param probeGpu - Whether to check GPU passthrough after the CPU probe succeeds. On Linux Docker, retry a
 * failed CUDA smoke test for physical GPUs using the reviewed trainer's NVML-verified device mapping.
 * @param host - Host command adapter.
 * @returns Host inventory and sandbox smoke-test results.
 */
export function doctorHardware(mode: Facts['mode'], engine: Engine, oci: OciProbe | undefined, probeGpu: boolean,
  host = local): HardwareProfile {
  const ociCommand = probeGpu && oci?.enginePath && oci.engineArgs?.length && matrix().ociReady(engine, oci)
    ? [oci.enginePath, ...oci.engineArgs] : null
  const options = {
    mode: mode === 'native' ? 'L1_BWRAP' : 'L1_OCI', engine,
    ...!ociCommand ? { gpuLeases: { busyGpuUuids: [], quarantinedGpuUuids: [], exclusiveReadyGpuUuids: [] } } : {},
  } satisfies Parameters<typeof probeHardwareProfile>[0]
  const boundHost = {
    ...host, ociCommand,
    ...(ociCommand && process.platform === 'win32' ? { hostPython: trustedPython() } : {}),
  }
  const hardware = probeHardwareProfile(options, boundHost)
  const cuda = hardware.backends.cuda
  if (host.os !== 'linux' || engine !== 'docker' || !ociCommand || cuda.runnableInSandbox
    || !cuda.devices.some(device => device.uuid.startsWith('GPU-') && !device.migEnabled)) return hardware

  let python: string
  try { python = host.python ? host.python() : trustedPython() }
  catch (error) {
    if (!(error instanceof Refusal)) throw error
    return hardware
  }
  const driverHelpers = fileURLToPath(new URL('../host/', import.meta.resolve('@deepseek-ai/dsh-gis-sandbox-runner/hardware')))
  return probeHardwareProfile(options, {
    ...boundHost,
    run(command, ...args) {
      if (command === ociCommand[0] && args[ociCommand.length - 1] === 'create'
        && args.some(arg => arg.startsWith('--gpus=device=GPU-'))) {
        return host.run(python, '-I', '-B', '-c', directGpuCreate, driverHelpers, command, ...args)
      }
      return host.run(command, ...args)
    },
  })
}

/** Diagnose prerequisites without reading a key or starting a VM.
 * @param mode - Native Linux isolation or local OCI.
 * @param root - Existing instance volume.
 * @param minBytes - Deployment disk requirement.
 * @param host - Injectable probe adapter.
 * @param memory - Explicit Linux opt-in to credentials held in memory.
 * @param options - Engine, pack selection, instance-bound OCI probe inputs and an optional cancellation checkpoint
 * that receives any unconfirmed cleanup reason.
 * @returns Bounded readiness and host diagnostics, including Broker counts. Zero Broker RAM blocks core readiness.
 * A launch check refuses unavailable required OCI before DSH spawns.
 * @throws If a checkpoint interrupts the diagnosis, an observed OCI cleanup failure takes precedence.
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
  options.checkpoint?.()
  const oci = mode === 'oci' ? probe(engine, 'gis-oci-cpu', options.workspace, options.forLaunch === true) : undefined
  const reason = oci?.reason
  const cleanupFailure = reason === 'OCI_PROBE_CLEANUP_FAILED' || reason === 'OCI_PROBE_FAILED' ? reason : undefined
  function checkpoint() {
    try { options.checkpoint?.(cleanupFailure) }
    catch (error) {
      if (cleanupFailure) throw new Refusal(cleanupFailure)
      throw error
    }
  }
  checkpoint()
  const summary = readResourceBrokerSummary(undefined, () => host.resources?.() ?? probeHostResources(), brokerPython(host))
  const broker = readinessMatrix.projectBrokerSummary(summary)
  checkpoint()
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
  const run = (cmd: string, ...args: string[]) => {
    checkpoint()
    return host.run(cmd, ...args)
  }
  const available = (cmd: string, ...args: string[]) => run(cmd, ...args) !== null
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
  const wsl2 = windows ? /\b2\s*$/mu.test(run('wsl.exe', '--list', '--verbose') ?? '') : null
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
  let modeAViewer: Detail['qgis']['modeAViewer'] = 'not-probed'
  if (linux) {
    const xpra = run('which', 'xpra')
    const share = join(xpra && isAbsolute(xpra) ? dirname(dirname(xpra)) : '/usr', 'share')
    const xpraReady = /^xpra v?\d+(?:\.\d+){1,3}(?:[-+][\w.-]+)?$/iu.test(run('xpra', '--version') ?? '')
    const html5Ready = ['xpra/www', 'xpra-html5', 'xpra-html5/www'].some(path => ['index.html', 'js/Client.js'].every(asset =>
      available('/usr/bin/test', '-f', join(share, path, asset)) && available('/usr/bin/test', '-r', join(share, path, asset))))
    const helpersReady = available('which', 'Xvfb') && available('which', 'qgis')
    check('xpra', xpraReady, 'Install Xpra to enable interactive QGIS viewing.', linuxInstall('xpra'), false)
    check('xpra-html5', html5Ready, 'Install the Xpra HTML5 client for browser viewing.', linuxInstall('xpra-html5'), false)
    check('qgis-mode-a-helpers', helpersReady, 'Install the QGIS desktop and Xvfb for interactive viewing.',
      linuxInstall('qgis xorg-x11-server-Xvfb', 'qgis xvfb'), false)
    modeAViewer = xpraReady && html5Ready && helpersReady ? 'prerequisites-met' : 'unavailable'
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
  checkpoint()
  const hardware = doctorHardware(mode, engine, oci, probeGpu, host)
  checkpoint()
  const backgroundRender = !linux || mode !== 'native' || !hardware.sandbox.bwrap ? 'not-probed'
    : probeQgisRender(host) ? 'ready' : 'unavailable'
  if (backgroundRender === 'unavailable') {
    check('qgis-background-render', false, 'Install system PyQGIS and verify offscreen rendering in the native sandbox.',
      linuxInstall('qgis-python', 'python3-qgis'), false)
  }
  const cpuRuntimeReady = mode === 'oci' ? sandboxReady : checks.some(row => row.name === 'gdal' && row.ok)
  const readiness = readinessMatrix.capabilityMatrix({
    platform: os, mode, engine, packs: options.packs, cpuRuntimeReady, coreReady: checks.every(row => !row.required || row.ok),
    nativeSandboxReady: hardware.sandbox.bwrap, qgisReady: backgroundRender === 'ready',
    qgisExtrasReady: modeAViewer === 'prerequisites-met',
    gpuReady: hardware.backends.cuda.runnableInSandbox, oci,
    authoringAuthorized: options.authoringAuthorized, credential: options.credential, broker,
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
  const hints: DoctorHint[] = []
  if (!options.forLaunch && suspectedFakeIp(host.interfaces)) hints.push({ code: 'FAKE_IP_PROXY_DETECTED' })
  const hint = brokerHint(summary, broker)
  if (hint) hints.push(hint)
  return readinessMatrix.boundedProjection({ ...readiness, degraded, observedAt: Date.now(),
    profiles: [{ name: 'gis-core' as const, ready: readiness.ready, degraded }],
    os, arch, node, freeBytes, minBytes, engines, wsl2, checks, hardwareProfile, qgis: { backgroundRender, modeAViewer },
    ...(hints.length ? { hints } : {}),
  })
}
