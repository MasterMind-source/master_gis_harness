/** Resolve and probe the GIS profile environment using Node built-ins. */
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, readFile, readlink, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { readResourceBrokerSummary } from '../../packages/gis/sandbox-runner/hardware/index.mjs'
import { boundedProjection, capabilityMatrix, ociReady, projectBrokerSummary } from './matrix.mjs'

class ProbeFailure extends Error {}
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/u
const optionalCoreChecks = new Set(['qgis', 'gpuPython'])

function safeReason(error) {
  if (error instanceof ProbeFailure) return error.message
  if (error?.code === 'ENOENT') return 'ENOENT: A required file is missing'
  if (error?.code === 'EACCES' || error?.code === 'EPERM') return 'EACCES: A required operation was denied'
  return 'The runtime probe failed'
}

const sandboxArgs = ['--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--cap-drop', 'ALL']
const envSpec = new URL('env-spec.json', import.meta.url)
const cleanEnv = {
  PATH: '/usr/bin:/bin', LC_ALL: 'C', HOME: '/nonexistent',
  PROJ_NETWORK: 'OFF', GDAL_PAM_ENABLED: 'NO', GDAL_CONFIG_FILE: '/dev/null',
  GDAL_DRIVER_PATH: 'disable', GDAL_PYTHON_DRIVER_PATH: 'disable', QT_QPA_PLATFORM: 'offscreen',
}

const installs = new Map(Object.entries({
  hostPython: ['python3'], workerPython: ['python3.14'], python: ['python3.14'], webPythonSandbox: ['python3.14'],
  gdal: ['python3-gdal'], proj: ['proj-data', 'proj-data'],
  qgis: ['qgis'], grass: ['grass'], bwrap: ['bubblewrap'], webBwrap: ['bubblewrap'],
  mv: ['coreutils'], webMv: ['coreutils'], sha256sum: ['coreutils'], timeout: ['coreutils'],
  tar: ['tar'], prlimit: ['util-linux'],
  xpra: ['xpra'], 'xpra-html5': ['xpra-html5'], gdal_translate: ['gdal', 'gdal-bin'],
}))

const extraHints = new Map([
  ['xpra', 'Install Xpra for interactive QGIS windows.'],
  ['xpra-html5', 'Install the HTML5 client to view interactive QGIS in a browser.'],
])

function remediation(id, check) {
  const packages = installs.get(id) ?? (check.rootConfig ? [] : installs.get(check.kind))
  const [fedora, debian = fedora] = packages ?? []
  const linux = fedora ? [['Fedora', 'sudo dnf install ' + fedora], ['Debian / Ubuntu', 'sudo apt install ' + debian]]
    : check.kind === 'pysheds' ? [['CPython 3.14 venv',
      'python3.14 -m venv .gis-python && .gis-python/bin/python -m pip install "pysheds>=0.5,<0.6"']]
      : check.kind === 'userns' ? [['Check user namespaces', 'unshare --user --map-root-user true']]
        : check.kind === 'proc' ? [['Check /proc', 'findmnt /proc && readlink /proc/self/ns/user']]
          : [['Recheck deployment', 'node scripts/gis-doctor/cli.mjs --human']]
  return [
    ...linux.map(([label, command]) => ({ platform: 'linux', label, command })),
    { platform: 'darwin', label: 'Linux VM', command: 'brew install --cask multipass && multipass launch' },
    { platform: 'win32', label: 'Linux in WSL2 (PowerShell)', command: 'wsl --install' },
  ]
}

const gdalProbe = `
import json
from osgeo import gdal, ogr, osr
osr.UseExceptions()
srs = osr.SpatialReference()
srs.ImportFromEPSG(4326)
print(json.dumps(dict(version=gdal.VersionInfo("RELEASE_NAME"), ogrDrivers=ogr.GetDriverCount(),
    projVersion=".".join(str(get()) for get in (osr.GetPROJVersionMajor, osr.GetPROJVersionMinor, osr.GetPROJVersionMicro)),
    projSearchPaths=osr.GetPROJSearchPaths())))
`

const pythonProbe = `
import json, platform, sys, sysconfig
print(json.dumps(dict(
    version=platform.python_version(), implementation=sys.implementation.name, machine=platform.machine(),
    soabi=sysconfig.get_config_var("SOABI"), extensionSuffix=sysconfig.get_config_var("EXT_SUFFIX"),
    pythonPlatform=sysconfig.get_platform(), prefix=sys.prefix)))
`

function recordPython(details, output) {
  const { prefix, ...runtime } = JSON.parse(output)
  Object.assign(details, runtime)
  if (details.implementation !== 'cpython') throw new ProbeFailure('Expected CPython')
  details.version = versionOf(details.version)
  return prefix
}

function isPath(path) {
  return typeof path === 'string' && isAbsolute(path) && resolve(path) === path && path !== '/' && !path.includes('\0')
}

function settings(profile, keys = [], envKeys = [], config = {}, env = {}) {
  const scopes = [
    [config.profiles?.[profile], 'profiles.' + profile + '.'],
    [config, ''],
  ]
  for (const [scope, label] of scopes) {
    for (const key of keys) {
      const [plugin, field] = key.split('.')
      const value = field ? scope?.plugins?.[plugin]?.[field] : scope?.[key]
      if (value !== undefined) return { value, source: 'config.' + label + (field ? 'plugins.' : '') + key }
    }
  }
  for (const key of envKeys) {
    if (env[key]) return { value: env[key], source: 'env.' + key }
  }
}

async function locate(paths, executable, details) {
  for (const path of paths) {
    details.configuredPath = path
    delete details.resolvedRealpath
    if (!isPath(path)) throw new ProbeFailure('Expected a normalized absolute file path')
    try {
      const canonical = await realpath(path)
      details.resolvedRealpath = canonical
      if (!(await stat(canonical)).isFile()) throw new ProbeFailure('Expected a regular file')
      await access(canonical, executable ? constants.X_OK | constants.R_OK : constants.R_OK)
      return path
    } catch (error) {
      if (paths.length === 1 || path === paths.at(-1) || error.code !== 'ENOENT') throw error
    }
  }
  throw new ProbeFailure('No file candidates configured')
}

function compareVersions(a, b) {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0)
    if (difference) return difference
  }
  return 0
}

function versionOf(text) {
  const version = text.match(/\b\d+\.\d+(?:\.\d+)?\b/u)?.[0]
  if (!version) throw new ProbeFailure('Version output did not contain a numeric release')
  return version
}

async function command(path, args, signal, env = cleanEnv) {
  signal?.throwIfAborted()
  return new Promise((accept, reject) => {
    const stop = () => child.kill('SIGKILL')
    const child = execFile(path, args, {
      env, cwd: '/', timeout: 8000, maxBuffer: 256 * 1024, killSignal: 'SIGKILL',
    }, (error, stdout, stderr) => {
      signal?.removeEventListener('abort', stop)
      if (signal?.aborted) reject(signal.reason)
      else if (error) reject(new ProbeFailure(error.killed ? 'Probe exceeded its time or output budget' : 'Probe command failed'))
      else accept((stdout + stderr).trim())
    })
    signal?.addEventListener('abort', stop, { once: true })
  })
}

function readonlyArgs() {
  return [...sandboxArgs, '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp']
}

async function probe(profile, id, spec, previous, options, details) {
  const { config, env, signal } = options
  const prefix = settings(profile, spec.prefixConfig, spec.prefixEnv, config, env)
  const configured = settings(profile, spec.config, spec.env, config, env)
  const selected = prefix?.source.startsWith('config.') && configured?.source.startsWith('env.') ? undefined : configured
  const dependency = previous.get(spec.dependency)
  const python = (code, path = dependency?.configuredPath) => command(path, ['-I', '-B', '-c', code], signal)

  switch (spec.kind) {
    case 'html5': {
      for (const root of spec.paths) {
        try {
          const client = join(root, 'js', 'Client.js')
          if (!(await stat(client)).isFile()) continue
          await access(client, constants.R_OK)
          await locate([join(root, 'index.html')], false, details)
          return
        } catch (error) {
          if (!['ENOENT', 'EACCES', 'ENOTDIR'].includes(error.code)) throw error
        }
      }
      throw new ProbeFailure('No readable Xpra HTML5 client assets found')
    }
    case 'proc':
      if (process.platform !== 'linux') throw new ProbeFailure('Linux /proc is required')
      await readFile('/proc/self/mountinfo', 'utf8')
      await stat('/proc/self/ns/user')
      details.resolvedRealpath = '/proc'
      return
    case 'userns': {
      await command(dependency.configuredPath, [
        ...sandboxArgs, '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib',
        '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--tmpfs', '/tmp',
        '--', '/usr/bin/sh', '-ec',
        'test "$(/usr/bin/readlink /proc/self/ns/user)" != "$1"; if /usr/bin/unshare --user /usr/bin/true 2>/dev/null; then exit 1; fi',
        'gis-doctor', await readlink('/proc/self/ns/user'),
      ], signal)
      details.resolvedRealpath = dependency.resolvedRealpath
      return
    }
    case 'webPythonSandbox': {
      const executable = dependency.resolvedRealpath
      const system = executable.startsWith('/usr/')
      const path = system ? executable : '/python'
      const bwrap = previous.get('webBwrap').configuredPath
      details.resolvedRealpath = executable
      const output = await command(bwrap, [
        ...sandboxArgs, '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib',
        '--symlink', 'usr/lib64', '/lib64', '--dev', '/dev', '--proc', '/proc',
        '--tmpfs', '/tmp', ...(system ? [] : ['--ro-bind', executable, path]), '--chdir', '/tmp',
        '--', path, '-I', '-B', '-c', pythonProbe,
      ], signal)
      recordPython(details, output)
      return
    }
    case 'gdal':
      Object.assign(details, JSON.parse(await python(gdalProbe)))
      if (details.ogrDrivers < 1) throw new ProbeFailure('OGR has no registered drivers')
      return
    case 'proj':
      details.version = dependency.projVersion
      await locate(selected ? [selected.value] : dependency.projSearchPaths.map(path => join(path, 'proj.db')), false, details)
      return
    case 'pysheds':
      details.version = await command(previous.get('bwrap').configuredPath, [
        ...readonlyArgs(), '--setenv', 'HOME', '/tmp', '--setenv', 'NUMBA_CACHE_DIR', '/tmp',
        '--', dependency.configuredPath, '-I', '-B', '-c',
        'from pysheds.grid import Grid; from importlib.metadata import version; print(version("pysheds"))',
      ], signal)
      details.version = versionOf(details.version)
      return
    case 'python': {
      const root = settings(profile, spec.rootConfig, spec.rootEnv, config, env)
      if (spec.rootConfig) {
        if (!root || !isPath(root.value)) throw new ProbeFailure('GPU Python requires a normalized absolute installation root')
        await locate([join(root.value, 'bin', 'python3.12')], true, details)
        const canonicalRoot = await realpath(root.value)
        if (!details.resolvedRealpath.startsWith(canonicalRoot + '/')) {
          throw new ProbeFailure('GPU Python executable resolves outside the installation root')
        }
        const executable = join(canonicalRoot, 'bin', 'python3.12')
        const output = await command(executable, ['-I', '-S', '-B', '-c', pythonProbe], signal, {
          ...cleanEnv, LD_LIBRARY_PATH: join(canonicalRoot, 'lib'),
        })
        const prefix = recordPython(details, output)
        const machine = { arm64: 'aarch64', x64: 'x86_64' }[process.arch]
        const soabi = `cpython-312-${machine}-linux-gnu`
        if (!machine || prefix !== canonicalRoot || details.machine !== machine
          || details.pythonPlatform !== `linux-${machine}` || details.soabi !== soabi || details.extensionSuffix !== `.${soabi}.so`) {
          throw new ProbeFailure('GPU Python architecture or CPython ABI mismatch')
        }
      } else {
        const path = await locate(selected ? [selected.value] : spec.paths, true, details)
        recordPython(details, await python(pythonProbe, path))
      }
      return
    }
    case 'version': {
      if (!selected && prefix && !isPath(prefix.value)) {
        details.configuredPath = prefix.value
        throw new ProbeFailure('Expected a normalized absolute QGIS prefix')
      }
      const paths = selected ? [selected.value] : prefix
        ? spec.paths.map(path => join(prefix.value, 'bin', path.split('/').at(-1))) : spec.paths
      const path = await locate(paths, true, details)
      const bwrap = previous.get('bwrap')
      const output = spec.sandbox ? await command(bwrap.configuredPath, [
        ...readonlyArgs(), '--clearenv', ...Object.entries({
          ...cleanEnv, HOME: '/tmp', XDG_RUNTIME_DIR: '/tmp', XDG_CACHE_HOME: '/tmp',
          ...(isPath(prefix?.value) ? { QGIS_PREFIX_PATH: prefix.value } : {}),
        }).flatMap(([key, value]) => ['--setenv', key, value]),
        '--', path, '--version',
      ], signal) : await command(path, ['--version'], signal)
      details.version = versionOf(output)
      if (spec.gnu && !/\bGNU\b/u.test(output)) throw new ProbeFailure('Expected a GNU utility')
      if (spec.mvFlags) {
        const help = await command(path, ['--help'], signal)
        if (!help.includes('--no-copy') || !help.includes('none-fail')) throw new ProbeFailure('mv lacks --no-copy or --update=none-fail')
      }
      return
    }
    default:
      throw new Error('Unknown probe kind for ' + id)
  }
}

/** Read an environment specification from disk. */
export async function loadEnvSpec(path = envSpec) {
  const spec = JSON.parse(await readFile(path, 'utf8'))
  if (spec?.schemaVersion !== 1 || !spec.profiles || !spec.checks) throw new Error('Invalid environment specification')
  return spec
}

async function selectedOciProbe(engine) {
  const { probeContainers } = await import('../../packages/gis/launcher-core/src/containers.ts')
  return probeContainers(engine)
}

async function ociGpuReady(engine, oci) {
  const { doctorHardware } = await import('../../packages/gis/launcher-core/src/doctor.ts')
  return doctorHardware('oci', engine, oci, true).backends.cuda.runnableInSandbox
}

async function nativeCredentialStatus() {
  const { credentialStatus } = await import('../../packages/gis/launcher-core/src/credentials.ts')
  return credentialStatus()
}

function mergeCapabilities(matrices) {
  const rank = { ready: 0, degraded: 1, blocked: 2 }
  const first = matrices[0].capabilities
  return Object.fromEntries(Object.keys(first).map(id => {
    const candidates = matrices.map(matrix => matrix.capabilities[id])
    const selected = candidates.filter(candidate => candidate.reason.code !== 'PACK_NOT_SELECTED')
    return [id, selected.reduce((worst, candidate) =>
      rank[candidate.status] > rank[worst.status] ? candidate : worst, selected[0] ?? candidates[0])]
  }))
}

/** Diagnose profiles and serialize only safe probe fields. In OCI mode the local engine proves CPU worker readiness.
 * @param options - Profile, deployment config, environment, optional probe adapters and cancellation.
 * @returns A bounded schema version 2 readiness report with read-only Broker health.
 */
export async function diagnose({
  profile = 'all', config = {}, env = process.env, spec, signal, platform = process.platform,
  probeOci = selectedOciProbe, probeGpu = ociGpuReady, probeCredential = nativeCredentialStatus,
} = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Expected a JSON config object')
  const publicSpec = await loadEnvSpec()
  spec ??= publicSpec
  const mode = config.mode ?? (platform === 'linux' ? 'native' : 'oci')
  const engine = config.engine ?? env.GIS_OCI_ENGINE ?? 'docker'
  const packs = config.packs
  if (!['native', 'oci'].includes(mode) || !['docker', 'podman'].includes(engine)
    || (packs !== undefined && (!Array.isArray(packs) || packs.some(pack =>
      typeof pack !== 'string' || !/^gis-pack-[a-z0-9-]{1,80}$/u.test(pack))))) {
    throw new Error('Invalid Doctor mode, engine or pack selection')
  }
  const names = profile === 'all' ? Object.keys(spec.profiles) : [profile]
  if (!names.length || names.some(name => !identifier.test(name) || !Object.hasOwn(spec.profiles, name))) {
    throw new Error('Unknown Doctor profile')
  }
  signal?.throwIfAborted()
  const oci = mode === 'oci' ? await probeOci(engine) : undefined
  signal?.throwIfAborted()
  const gpuReady = mode === 'oci' && ociReady(engine, oci)
    && (packs === undefined || packs.includes('gis-pack-geoai-dev')) && await probeGpu(engine, oci)
  signal?.throwIfAborted()
  const credential = config.checkCredential === true ? await probeCredential() : undefined
  signal?.throwIfAborted()
  const broker = projectBrokerSummary(readResourceBrokerSummary(env.GIS_RESOURCE_BROKER_DB, undefined, env.GIS_HOST_PYTHON))

  const profiles = []
  const matrices = []
  for (const name of names) {
    const { required, optional } = spec.profiles[name]
    const previous = new Map()
    const checks = []
    for (const id of mode === 'native' && platform === 'linux' ? new Set([...required, ...optional]) : []) {
      signal?.throwIfAborted()
      if (!identifier.test(id) || !Object.hasOwn(spec.checks, id)) throw new Error('Unknown Doctor check')
      const check = spec.checks[id]
      const publicCheck = Object.hasOwn(publicSpec.checks, id) ? publicSpec.checks[id] : undefined
      const isRequired = required.includes(id) && !(name === 'gis-core' && optionalCoreChecks.has(id))
      const result = { id, ...(publicCheck?.label ? { label: publicCheck.label } : {}), required: isRequired, status: 'ok' }
      const details = {}
      const prerequisites = [check.dependency, ...(check.requires ?? []),
        ...(check.sandbox ? ['bwrap', 'userns'] : [])].filter(Boolean)
      const unavailable = prerequisites.find(dep => previous.get(dep)?.status !== 'ok')
      try {
        if (unavailable) {
          result.status = 'skip'
          result.reason = 'A prerequisite is unavailable'
        } else {
          await probe(name, id, check, previous, { config, env, signal }, details)
          if ((check.minVersion && compareVersions(details.version, check.minVersion) < 0)
            || (check.maxVersionExclusive && compareVersions(details.version, check.maxVersionExclusive) >= 0)) {
            throw new ProbeFailure('The runtime version is outside the supported bounds')
          }
        }
      } catch (error) {
        signal?.throwIfAborted()
        result.status = result.required ? 'fail' : 'warn'
        result.reason = safeReason(error)
      }
      if (result.status !== 'ok') {
        result.hint = publicCheck?.hint ?? extraHints.get(id) ?? 'Verify the deployment paths and runtime versions, then retry.'
        const target = unavailable ?? id
        const known = Object.hasOwn(publicSpec.checks, target) ? publicSpec.checks[target] : {}
        result.remediation = remediation(target, known)
      } else if (typeof details.version === 'string' && /^\d{1,6}(?:\.\d{1,6}){1,2}$/u.test(details.version)) {
        result.version = details.version
      }
      previous.set(id, { ...details, status: result.status })
      checks.push(result)
    }
    const ok = id => previous.get(id)?.status === 'ok'
    const ready = mode === 'oci' ? ociReady(engine, oci) : checks.every(check => !check.required || check.status === 'ok')
    const matrix = capabilityMatrix({
      platform, mode, engine, packs: packs ?? (name === 'gis-dev-authoring' ? ['gis-pack-geoai-dev'] : undefined),
      coreReady: mode === 'oci' ? ready : checks.every(check => check.status === 'ok'
        || !publicSpec.profiles['gis-core'].required.includes(check.id) || optionalCoreChecks.has(check.id)),
      cpuRuntimeReady: mode === 'oci' ? ready : ok('workerPython') && ok('gdal') && ok('proj'),
      nativeSandboxReady: ok('userns'),
      qgisReady: ok('qgis'),
      qgisExtrasReady: ['xpra', 'xpra-html5'].every(id => !previous.has(id) || ok(id)),
      gpuReady, oci, credential, broker, authoringAuthorized: config.authorizeGeoaiDev === true,
    })
    matrices.push(matrix)
    // Custom check-only profiles still use their declared exit semantics on Linux.
    const profileReady = platform === 'linux' && mode === 'native' ? ready && broker.availableRamMiB !== 0 : matrix.ready
    const degraded = matrix.degraded || checks.some(check => !check.required && check.status !== 'ok')
    profiles.push({ name, ready: profileReady, degraded, checks })
  }
  const restart = 'Finish active work. Send SIGTERM to dsh, wait for shutdown to drain and verify the port is free. '
    + 'Run dsh --profile <profile> for a ready target. Authenticate in the browser with the new URL and start a fresh session.'
  return boundedProjection({
    schemaVersion: matrices[0].schemaVersion, observedAt: Date.now(), mode, engine,
    ...(packs === undefined ? {} : { packs: matrices[0].packs }),
    ...(matrices[0].credential ? { credential: matrices[0].credential } : {}),
    ready: profiles.every(entry => entry.ready), degraded: profiles.some(entry => entry.degraded),
    capabilities: mergeCapabilities(matrices), broker,
    profiles: profiles.map(({ name, ready, degraded }) => ({ name, ready, degraded })),
  }, { restart }, { profiles })
}

/** Format profile readiness and diagnostics for a terminal. */
export function formatHuman(report, platform = process.platform) {
  const lines = report.profiles.map(({ name, ready, degraded, checks = [] }) => {
    const issues = checks.filter(check => check.status !== 'ok')
      .flatMap(check => [
        `  ${check.status} ${check.label ?? check.id} (${check.required ? 'required' : 'optional'}) — ${check.reason}. ${check.hint}`,
        ...(check.remediation ?? []).filter(fix => fix.platform === platform).map(fix => `    ${fix.label}\n    ${fix.command}`)])
    const ok = checks.filter(check => check.status === 'ok').length
    const status = ids => checks.filter(check => ids.includes(check.id))
      .map(check => [check.label ?? check.id, check.status, check.version].filter(Boolean).join(' ')).join(', ')
    const sandbox = status(['bwrap', 'userns', 'webBwrap', 'webUserns'])
    const runtimes = status(['hostPython', 'workerPython', 'gpuPython'])
    const engines = status(['gdal', 'proj', 'qgis', 'grass', 'pysheds'])
    return [`${name} — ${ready ? degraded ? 'ready, optional features degraded' : 'ready' : 'blocked'} (${ok}/${checks.length} checks OK)`,
      runtimes && '  Python — ' + runtimes, sandbox && '  Sandbox — ' + sandbox,
      engines && '  Local engines — ' + engines, ...issues].filter(Boolean).join('\n')
  })
  const capabilities = Object.entries(report.capabilities).map(([id, entry]) =>
    `${id} — ${entry.status}. ${entry.reason.message} ${entry.remediation}`)
  const { status, availableRamMiB, lockedRamMiB, quarantined } = report.broker
  const broker = availableRamMiB === null ? `Broker — ${status}`
    : `Broker — ${status}, RAM ${availableRamMiB} MiB available and ${lockedRamMiB} MiB locked, ${quarantined} quarantined leases`
  return [...lines, broker, ...capabilities, report.truncated ? 'Additional probe detail exceeded the report limit.' : report.restart].join('\n')
}
