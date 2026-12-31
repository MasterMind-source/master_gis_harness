/** Offline probes of host inventory and the configured GIS sandbox. */
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { availableParallelism, cpus, freemem, homedir, tmpdir, totalmem } from 'node:os'
import { basename, dirname, isAbsolute, join, posix, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'

const MiB = 2 ** 20
const sandboxMemoryMiB = 2048
const cpuImage = 'gis-oci-cpu:v7'
const gpuImages = new Map([
  ['x64', 'sha256:e8ab97403b837b832909c288346683ab458e6dbfbc443724ade346129f28f2b8'],
])
const smoke = 'gis-hardware-ok'
const cpuCode = `import sys; print('${smoke}') if sys.version_info >= (3, 13) else sys.exit(1)`
const cudaCode = `import json, torch
assert torch.cuda.device_count() == 1
assert torch.ones(1, device="cuda").add_(1).item() == 2
free, total = torch.cuda.mem_get_info()
print(json.dumps([free >> 20, total >> 20]))`
const nvidiaId = /^(?:GPU-|MIG-)[a-f0-9-]{36}$/iu
const tierRank = { hw_mig: 3, exclusive_uuid: 2, shared_soft: 1 }

/** Windows private access failed or the caller supplied only Node metadata. */
export class WindowsPrivatePermissionError extends Error {
  /** Stable refusal for an operation requiring private filesystem access. */
  code = 'WINDOWS_PRIVATE_PERMISSION_UNVERIFIED'

  constructor() {
    super('Private storage is unverified. Use a trusted Python runtime and check the Windows owner and ACL. Native Windows ACL verification is deferred for metadata-only callers.')
    this.name = 'WindowsPrivatePermissionError'
  }
}

/** Require private permissions using the caller's lstat or open-handle stat.
 * @param {Parameters<typeof import('./index.d.mts').assertPrivatePermissions>[0]} [entry] - Kind, mode, optional UID, and refusal.
 * Omit for a platform check before I/O.
 * @param {NodeJS.Platform} [platform] - Filesystem platform. Defaults to the Host platform.
 * @throws {WindowsPrivatePermissionError} On Windows. Invalid POSIX metadata raises the supplied refusal.
 */
export function assertPrivatePermissions(entry, platform = process.platform) {
  if (platform === 'win32') throw new WindowsPrivatePermissionError()
  if (entry === undefined) return
  const { stat, kind, mode, mask = 0o777, owner, invalid } = entry
  const uid = owner === 'current' ? process.getuid?.() : owner
  if (!(kind === 'directory' ? stat.isDirectory() : stat.isFile()) || stat.isSymbolicLink()
    || (stat.mode & mask) !== mode || (owner !== undefined && stat.uid !== uid)) throw invalid()
}

const privateHelper = fileURLToPath(new URL('../host/files.py', import.meta.url))
const privateLimit = 16 * MiB

function requireWindowsPython(trustedPython) {
  if (process.platform !== 'win32' || typeof trustedPython !== 'string'
    || !/^[a-z]:\\[^:\0]+\.exe$/iu.test(trustedPython) || win32.normalize(trustedPython) !== trustedPython) throw new WindowsPrivatePermissionError()
}

// A separate event loop observes helper failure even during synchronous SQLite calls.
function monitorPin({ request, state, python }) {
  function signal(value) {
    Atomics.store(state, 0, value)
    Atomics.notify(state, 0)
  }
  try {
    requireWindowsPython(python)
    const child = spawn(python, ['-I', '-B', '-S', privateHelper, '--pin'], {
      env: { SystemRoot: process.env.SystemRoot }, windowsHide: true, shell: false, stdio: 'pipe',
    })
    let releasing = false
    function fail() {
      signal(-1)
      child.kill()
    }
    child.on('error', fail)
    child.stdin.on('error', fail)
    child.stderr.on('error', fail)
    child.stdout.on('error', fail)
    child.stderr.on('data', fail)
    child.stdout.on('data', (data) => {
      if (data.toString() !== '1' || Atomics.load(state, 0) !== 0) fail()
      else signal(1)
    })
    child.once('close', (code) => {
      signal(releasing && code === 0 && Atomics.load(state, 0) === 1 ? 2 : -1)
      parentPort?.close()
    })
    parentPort.on('message', command => {
      if ((command === 'check' || command === 'wal') && request.kind === 'sqlite' && !releasing) {
        child.stdin.write(command === 'wal' ? 'W' : '?')
        return
      }
      if (command !== 'release' || releasing) return fail()
      releasing = true
      child.stdin.end()
    })
    child.stdin.write(JSON.stringify(request) + '\n')
  } catch (_error) {
    // No child diagnostics or private paths cross the worker channel.
    signal(-1)
  }
}

if (!isMainThread && process.platform === 'win32') {
  const data = workerData
  if (data && typeof data === 'object' && 'launcherPrivatePin' in data) {
    const pin = data.launcherPrivatePin
    if (!pin || typeof pin !== 'object' || !('request' in pin) || !('state' in pin)
      || !(pin.state instanceof Int32Array) || !(pin.state.buffer instanceof SharedArrayBuffer) || pin.state.length !== 1) {
      throw new WindowsPrivatePermissionError()
    }
    const { request, state } = pin
    if (!request || typeof request !== 'object' || !('path' in request) || typeof request.path !== 'string'
      || !('sid' in request) || typeof request.sid !== 'string' || !('kind' in request)
      || (request.kind !== 'sqlite' && request.kind !== 'config' && request.kind !== 'release')) {
      throw new WindowsPrivatePermissionError()
    }
    const { path, sid, kind } = request
    monitorPin({ request: { path, sid, kind }, state, python: pin.python })
  }
}

/** @type {typeof import('./index.d.mts').pinPrivatePath} */
export function pinPrivatePath(python, request) {
  requireWindowsPython(python)
  const state = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { launcherPrivatePin: { request, state, python } }, execArgv: [],
    env: { SystemRoot: process.env.SystemRoot },
  })
  worker.once('error', () => Atomics.store(state, 0, -1))
  worker.once('exit', () => Atomics.compareExchange(state, 0, 1, -1))
  function expect(value) {
    if (Atomics.load(state, 0) !== value) {
      void worker.terminate()
      throw new WindowsPrivatePermissionError()
    }
  }
  Atomics.wait(state, 0, 0, request.kind === 'release' ? 60_000 : 15_000)
  expect(1)
  return {
    check(mode) {
      expect(1)
      if (request.kind !== 'sqlite') return
      if (Atomics.compareExchange(state, 0, 1, 0) !== 1) throw new WindowsPrivatePermissionError()
      worker.postMessage(mode ?? 'check')
      Atomics.wait(state, 0, 0, 15_000)
      expect(1)
    },
    release() {
      worker.postMessage('release')
      Atomics.wait(state, 0, 1, 15_000)
      expect(2)
    },
  }
}

/** Complete one operation in the process that holds the verified handles.
 * @param {string} trustedPython - Absolute executable already authenticated by the launcher.
 * @param {import('./index.d.mts').WindowsPrivateRequest} request - Local drive path and operation.
 * @returns Verified principal, presence and any bytes read.
 * @throws {WindowsPrivatePermissionError} On refusal or unknown outcome. Do not retry writes blindly.
 */
export function windowsPrivateStorage(trustedPython, request) {
  const denied = new WindowsPrivatePermissionError()
  requireWindowsPython(trustedPython)
  const { op, path } = request
  const limit = op === 'read' ? request.maxBytes : 0
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > privateLimit) throw denied
  const data = op === 'write' ? request.data : Buffer.alloc(0)
  if (!(data instanceof Uint8Array) || data.byteLength > privateLimit) throw denied
  const header = { op, path, size: data.byteLength }
  if (op === 'read') header.maxBytes = limit
  if (op === 'verify' || op === 'ensure') header.kind = request.kind
  if (op === 'write') header.replace = request.replace
  if (op === 'sqlite') header.create = request.create
  const line = Buffer.from(JSON.stringify(header) + '\n')
  if (line.length > 65536) throw denied
  try {
    const result = spawnSync(trustedPython, ['-I', '-B', '-S', privateHelper, '--private'], {
      env: { SystemRoot: process.env.SystemRoot }, windowsHide: true, shell: false,
      input: Buffer.concat([line, data]), timeout: 15000, killSignal: 'SIGKILL', maxBuffer: limit + 1024,
    })
    if (result.error || result.status !== 0 || result.signal || result.stderr.length) throw denied
    const end = result.stdout.indexOf(10)
    if (end < 1 || end >= 1024) throw denied
    const { sid, present, size } = JSON.parse(result.stdout.toString('utf8', 0, end))
    const bytes = result.stdout.subarray(end + 1)
    if (typeof sid !== 'string' || !/^S-1-\d+(?:-\d+){1,15}$/u.test(sid) || typeof present !== 'boolean'
      || (!present && (op !== 'sqlite' || request.create)) || size !== bytes.length || size > limit) throw denied
    return { sid, present, data: bytes }
  } catch (error) {
    // Child diagnostics and launch errors may contain private names or input bytes.
    throw denied
  }
}

/**
 * @param {import('./index.d.mts').HardwareFactSource} profile - Measured fact fields.
 * @param {string} readbackHash - SHA-256 of the serialized full profile.
 * @returns Ordered hardware receipt facts.
 */
export function hardwareFacts(profile, readbackHash) {
  const checked = (field, value, unit, definition) => ({
    name: field, value, unit, definition, formulaVersion: '1', sourceField: 'profile.' + field, readbackHash,
  })
  return [
    checked('cpu.logicalCores', profile.cpu.logicalCores, 'cores', 'Logical host CPU cores'),
    checked('ram.availableMiB', profile.ram.availableMiB, 'MiB', 'Available host memory at sampling'),
    ...profile.broker && profile.broker.status !== 'read_error' ? [
      checked('broker.active', profile.broker.active, 'leases', 'Unsettled resource leases including quarantine'),
      checked('broker.quarantined', profile.broker.quarantined, 'leases', 'Leases retained for reconciliation'),
      checked('broker.lockedRamMiB', profile.broker.lockedRamMiB, 'MiB', 'RAM reserved by unsettled leases'),
      ...profile.broker.availableRamMiB === null ? [] : [
        checked('broker.availableRamMiB', profile.broker.availableRamMiB, 'MiB', 'Remaining broker RAM at sampling'),
      ],
    ] : [],
    checked('sandbox.bwrap', profile.sandbox.bwrap, 'boolean', 'Passed the bwrap CPU probe'),
    checked('sandbox.oci', profile.sandbox.oci, 'boolean', 'Passed the local OCI CPU probe'),
    checked('sandbox.gpuPassthrough', profile.sandbox.gpuPassthrough, 'boolean', 'Passed the isolated CUDA probe'),
    ...['cuda', 'rocm', 'mps', 'cpu'].flatMap(backend => [
      checked(`backends.${backend}.detected`, profile.backends[backend].detected, 'boolean', 'Detected on the host'),
      checked(`backends.${backend}.runnableInSandbox`, profile.backends[backend].runnableInSandbox, 'boolean', 'Verified in the selected GIS sandbox'),
    ]),
  ]
}

const local = {
  os: process.platform,
  arch: process.arch,
  run(command, ...args) {
    const env = { LC_ALL: 'C' }
    for (const key of ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TEMP', 'TMP', 'XDG_RUNTIME_DIR', 'LOCALAPPDATA', 'APPDATA', 'PATHEXT']) {
      if (process.env[key]) env[key] = process.env[key]
    }
    const result = spawnSync(command, args, {
      env, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', maxBuffer: MiB,
      windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    })
    return result.status === 0 ? result.stdout.trim() : null
  },
}

function sysText(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) return ''
    throw error
  }
}

function integer(value) {
  return /^\d+$/u.test(value ?? '') && Number.isSafeInteger(Number(value)) ? Number(value) : 0
}

function memoryFile(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
}

function mountPath(field) {
  return field.replace(/\\([0-7]{3})/gu, (_, code) => String.fromCharCode(parseInt(code, 8)))
}

// In a hybrid hierarchy the memory controller can still belong to v1.
function memoryMount(membership, mounts) {
  const legacy = membership.match(/^\d+:(?:[^:,\n]+,)*memory(?:,[^:,\n]+)*:(\/.*)$/mu)
  const group = (legacy ?? membership.match(/^0::(\/.*)$/mu))?.[1]
  if (!group || posix.normalize(group) !== group) return undefined
  let result
  for (const line of mounts.split('\n')) {
    const [fields, filesystem] = line.split(' - ')
    if (!filesystem) continue
    const [type, , options] = filesystem.split(' ')
    if (legacy ? type !== 'cgroup' || !options?.split(',').includes('memory') : type !== 'cgroup2') continue
    const [, , , rawRoot, rawMount] = fields.split(' ')
    if (!rawRoot || !rawMount) continue
    const root = mountPath(rawRoot)
    const mount = posix.resolve('/', mountPath(rawMount))
    if (!root.startsWith('/') || !rawMount.startsWith('/')) continue
    if (root !== '/' && group !== root && !group.startsWith(root + '/')) continue
    // Prefer the mount exposing the most ancestors over a nested bind mount.
    if (!result || root.length < result.root.length) {
      result = { root, mount, leaf: posix.join(mount, group.slice(root.length)), v1: Boolean(legacy) }
    }
  }
  return result
}

/** @type {typeof import('./index.d.mts').linuxMemoryHeadroomMiB} */
export function linuxMemoryHeadroomMiB(availableMiB, read = memoryFile) {
  try {
    const hierarchy = memoryMount(read('/proc/self/cgroup') ?? '', read('/proc/self/mountinfo') ?? '')
    if (!hierarchy) return null
    const { leaf, mount, root, v1 } = hierarchy
    let free = availableMiB
    for (let dir = leaf; ; dir = posix.dirname(dir)) {
      const limit = read(posix.join(dir, v1 ? 'memory.limit_in_bytes' : 'memory.max'))?.trim()
      // The real v2 hierarchy root has no memory.max. A delegated root can have one.
      if (limit === undefined && dir === mount && root === '/' && !v1) break
      if (limit !== (v1 ? '-1' : 'max')) {
        const used = read(posix.join(dir, v1 ? 'memory.usage_in_bytes' : 'memory.current'))?.trim()
        if (!/^\d+$/u.test(limit) || !/^\d+$/u.test(used)) return null
        const remaining = BigInt(limit) - BigInt(used)
        free = Math.min(free, Math.max(0, Number(remaining / BigInt(MiB))))
      }
      if (dir === mount) break
    }
    return free
  } catch (error) {
    // A failed kernel read leaves exclusive admission without a verified limit.
    if (error instanceof Error && 'code' in error) return null
    throw error
  }
}

function hostResources(host, exclusive = false) {
  if (host.resources) return host.resources()
  const cpu = { logicalCores: Math.max(1, cpus().length), availableCores: availableParallelism(), arch: host.arch, platform: host.os }
  const ram = { totalMiB: Math.floor(totalmem() / MiB), availableMiB: Math.floor(freemem() / MiB) }
  if (host.os === 'darwin') {
    const count = integer(host.run('/usr/sbin/sysctl', '-n', 'hw.physicalcpu'))
    if (count > 0) cpu.physicalCores = count
  }
  if (host.os === 'linux' && host === local) {
    const memory = sysText('/proc/meminfo').match(/^MemAvailable:\s+(\d+) kB$/mu)
    if (memory) ram.availableMiB = Math.min(ram.totalMiB, Math.floor(integer(memory[1]) / 1024))
    const records = sysText('/proc/cpuinfo').trim().split(/\n\s*\n/u)
    const cores = records.map(record => {
      const socket = record.match(/^physical id\s*:\s*(\d+)$/mu)?.[1]
      const core = record.match(/^core id\s*:\s*(\d+)$/mu)?.[1]
      return socket === undefined || core === undefined ? undefined : `${socket}:${core}`
    })
    if (cores.every(core => core !== undefined)) cpu.physicalCores = new Set(cores).size
    if (exclusive) {
      return { cpu, ram, executionAvailableMiB: memory ? linuxMemoryHeadroomMiB(ram.availableMiB) : null }
    }
  }
  // Host free memory alone cannot attest the capacity of a separate OCI VM.
  return exclusive ? { cpu, ram, executionAvailableMiB: null } : { cpu, ram }
}

/** @type {typeof import('./index.d.mts').probeHostResources} */
export function probeHostResources(exclusive = false) {
  return hostResources(local, exclusive)
}

function json(text) {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
}

function unique(devices) {
  return [...new Map(devices.map(device => [device.uuid, device])).values()]
}

function cudaInventory(host) {
  const rows = host.run('nvidia-smi',
    '--query-gpu=uuid,name,memory.total,memory.free,mig.mode.current,compute_cap', '--format=csv,noheader,nounits')
  const devices = (rows ?? '').split('\n').flatMap(row => {
    const [uuid, ...fields] = row.split(',').map(field => field.trim())
    const [total, free, mig, compute] = fields.splice(-4)
    if (!nvidiaId.test(uuid) || !fields.length) return []
    const totalVramMiB = integer(total)
    return [{
      uuid, name: fields.join(', ').slice(0, 128), backend: 'cuda', totalVramMiB,
      freeVramMiB: Math.min(totalVramMiB, integer(free)),
      ...['Enabled', 'Disabled'].includes(mig) ? { migEnabled: mig === 'Enabled' } : {},
      .../^\d+\.\d+$/u.test(compute) ? { computeCapability: compute } : {},
    }]
  })
  const listed = !devices.length || devices.some(device => device.migEnabled)
    ? host.run('nvidia-smi', '-L') ?? '' : ''
  let parent
  for (const line of listed.split('\n')) {
    const uuid = line.match(/\(UUID: ((?:GPU|MIG)-[a-f0-9-]{36})\)/iu)?.[1]
    if (!uuid) continue
    if (line.startsWith('GPU ')) {
      parent = devices.find(row => row.uuid === uuid)
      if (!parent) {
        parent = { uuid, backend: 'cuda', name: line.slice(line.indexOf(':') + 1, line.indexOf('(UUID:')).trim().slice(0, 128),
          totalVramMiB: 0, freeVramMiB: 0 }
        devices.push(parent)
      }
    } else if (uuid.startsWith('MIG-') && parent) {
      parent.migEnabled = true
      devices.push({ ...parent, uuid, name: line.trim().split(' (UUID:')[0].slice(0, 128),
        totalVramMiB: 0, freeVramMiB: 0 })
    }
  }
  return { devices: unique(devices), detected: devices.length > 0 }
}

function rocmInventory(host) {
  const data = json(host.run('rocm-smi', '--showuniqueid', '--showproductname', '--showmeminfo', 'vram', '--json'))
  const cards = Object.entries(data ?? {}).filter(([key, row]) => /^card\d+$/u.test(key) && row && typeof row === 'object')
  const devices = cards.flatMap(([, row]) => {
    const uuid = row['Unique ID']
    if (typeof uuid !== 'string' || !/^0x[\da-f]+$/iu.test(uuid) || /^0x0+$/iu.test(uuid)) return []
    const total = integer(row['VRAM Total Memory (B)'])
    const used = integer(row['VRAM Total Used Memory (B)'])
    const name = String(row['Card Series'] ?? row['Card Model'] ?? 'AMD GPU').slice(0, 128)
    return [{ uuid, name, backend: 'rocm', totalVramMiB: Math.floor(total / MiB),
      freeVramMiB: row['VRAM Total Used Memory (B)'] === undefined ? 0 : Math.floor(Math.max(0, total - used) / MiB) }]
  })
  return { detected: cards.length > 0 || (host === local && host.os === 'linux' && existsSync('/dev/kfd')), devices: unique(devices) }
}

function mpsInventory(host) {
  if (host.os !== 'darwin') return false
  const displays = json(host.run('/usr/sbin/system_profiler', '-json', 'SPDisplaysDataType'))?.SPDisplaysDataType
  return Array.isArray(displays) && displays.some(row => typeof row?.spdisplays_metal === 'string'
    && /^(?:spdisplays_(?:supported|metal)|Metal(?:\s|$))/iu.test(row.spdisplays_metal))
}

function bwrapReady(host) {
  return host.os === 'linux' && host.run('/usr/bin/bwrap', '--unshare-all', '--unshare-user', '--disable-userns',
    '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--ro-bind', '/usr', '/usr',
    '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--dev', '/dev', '--proc', '/proc',
    '--size', '67108864', '--tmpfs', '/tmp', '--clearenv', '--ro-bind-try', '/etc/ld.so.cache', '/etc/ld.so.cache',
    '--remount-ro', '/', '--chdir', '/tmp', '--', '/usr/bin/python3', '-IB', '-c', cpuCode) === smoke
}

function localEngine(host, engine, python) {
  const workspace = process.env.GIS_WORKSPACE_ROOT
  const snapshot = process.env.GIS_DOCTOR_SNAPSHOT
  if (snapshot !== undefined && (!workspace || !isAbsolute(workspace) || dirname(snapshot) !== dirname(workspace))) {
    throw new Error('Invalid OCI workspace binding.')
  }
  if (process.platform === 'win32') requireWindowsPython(python)
  const runner = fileURLToPath(new URL('../host/runner.py', import.meta.url))
  return json(host.run(python ?? '/usr/bin/python3', '-I', '-B', runner, '--oci-binding', engine,
    ...snapshot === undefined ? [] : [workspace]))
}

function ociCommand(engine, host) {
  const binding = host.ociCommand === undefined
    ? localEngine(host, engine, host.hostPython ?? process.env.GIS_HOST_PYTHON) : host.ociCommand
  if (!Array.isArray(binding) || binding.length < 2 || !binding.every(arg => typeof arg === 'string')
    || !isAbsolute(binding[0])) return undefined
  const [binary, ...prefix] = binding
  const run = (...args) => host.run(binary, ...prefix, ...args)
  const format = engine === 'docker' ? '{{.OSType}}' : '{{.Host.Os}}'
  if (run('info', '--format', format) !== 'linux') return undefined
  return (image, python, code, device) => {
    const name = 'gis-hardware-' + randomUUID()
    const uid = process.getuid ? `${process.getuid()}:${process.getgid()}` : '1000:1000'
    const gpu = device ? [engine === 'docker' ? `--gpus=device=${device}` : `--device=nvidia.com/gpu=${device}`] : []
    const identity = engine === 'podman' ? ['--userns=keep-id'] : []
    function remove() {
      if (run('rm', '-f', name) !== null) return
      if (run('ps', '-aq', '--filter', 'name=' + name) === '') return
      throw Object.assign(new Error('GIS hardware probe cleanup failed. Inspect the local engine before retrying.'),
        { code: 'HARDWARE_PROBE_CLEANUP' })
    }
    // Name the container before starting so a timeout can be followed by removal.
    try {
      const id = run('create', '--pull=never', '--name', name, '--network=none', '--read-only', '--cap-drop=ALL',
        '--security-opt=no-new-privileges', '--pids-limit=128',
        `--memory=${sandboxMemoryMiB * MiB}`, `--memory-swap=${sandboxMemoryMiB * MiB}`,
        '--user', uid, '--workdir=/tmp', '--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=67108864', ...identity,
        ...gpu, '--entrypoint=' + python, image, '-IB', '-c', code)
      return /^[a-f0-9]{64}$/u.test(id ?? '') ? run('start', '--attach', id) : null
    } finally {
      remove()
    }
  }
}

function gpuCapability(detected, devices, runnableDevices, reason, missing) {
  const best = runnableDevices.reduce((best, row) =>
    !best || tierRank[row.isolationTier] > tierRank[best.isolationTier] ? row : best, undefined)
  return {
    detected, devices, runnableDevices, runnableInSandbox: best !== undefined,
    isolationTier: best?.isolationTier ?? 'unavailable', ...best ? {} : { reason: detected ? reason : missing },
  }
}

/** @type {typeof import('./index.d.mts').gpuLeaseStatus} */
export function gpuLeaseStatus(leases, devices = []) {
  const busyGpuUuids = []
  const quarantinedGpuUuids = []
  for (const { gpuDeviceUuid, state } of leases) {
    if (!gpuDeviceUuid) continue
    if (state === 'quarantined') quarantinedGpuUuids.push(gpuDeviceUuid)
    else busyGpuUuids.push(gpuDeviceUuid)
  }
  return { busyGpuUuids, quarantinedGpuUuids, exclusiveReadyGpuUuids: devices
    .filter(({ uuid }) => uuid.startsWith('GPU-') && !busyGpuUuids.includes(uuid) && !quarantinedGpuUuids.includes(uuid))
    .map(({ uuid }) => uuid) }
}

function defaultBrokerDirectory() {
  return join(homedir(), '.local', 'state', 'dsh-gis')
}

/** Resolve the shared per-user ledger independently of the workspace and DSH profile.
 * @param {string} [python] - Authenticated Windows interpreter.
 * @returns An absolute operator override or a file in a private user-owned state directory.
 */
export function resourceBrokerPath(python = process.env.GIS_HOST_PYTHON) {
  if (process.platform === 'win32') requireWindowsPython(python)
  const override = process.env.GIS_RESOURCE_BROKER_DB
  if (override !== undefined) {
    if (!isAbsolute(override)) throw new RangeError('Use an absolute GIS resource database path.')
    return override
  }
  const directory = defaultBrokerDirectory()
  if (process.platform === 'win32') {
    const missing = [directory]
    for (let path = dirname(directory); !lstatSync(path, { throwIfNoEntry: false }); path = dirname(path)) {
      if (path === dirname(path)) throw new WindowsPrivatePermissionError()
      missing.unshift(path)
    }
    for (const path of missing) windowsPrivateStorage(python, { op: 'ensure', path, kind: 'directory' })
    return join(directory, 'resource-broker.sqlite')
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const info = lstatSync(directory)
  if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) {
    throw new Error('GIS resource state requires a private user-owned directory.')
  }
  return join(directory, 'resource-broker.sqlite')
}

/** @type {typeof import('./index.d.mts').resourceBrokerReadPath} */
export function resourceBrokerReadPath() {
  return process.env.GIS_RESOURCE_BROKER_DB ?? join(defaultBrokerDirectory(), 'resource-broker.sqlite')
}

function resourceFile(path) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!stat) return null
  if (!stat.isFile() || stat.nlink !== 1n || (process.platform !== 'win32' && stat.uid !== BigInt(process.getuid()))) {
    throw Object.assign(new Error('Expected a user-owned broker file without links.'), { code: 'UNSAFE_BROKER_FILE' })
  }
  return { dev: String(stat.dev), ino: String(stat.ino), size: String(stat.size),
    mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs) }
}

/** @type {typeof import('./index.d.mts').resourceDatabaseIdentity} */
export function resourceDatabaseIdentity(path) {
  if (!isAbsolute(path) || process.platform === 'win32') throw new RangeError('Expected an absolute POSIX broker path.')
  const db = resourceFile(path)
  if (!db) return undefined
  resourceFile(path + '-shm')
  resourceFile(path + '-journal')
  return { db, wal: resourceFile(path + '-wal') }
}

function changedDatabase() {
  return Object.assign(new Error('Broker files changed. Inspect the ledger again.'), { code: 'BROKER_FILES_CHANGED' })
}

/** @type {typeof import('./index.d.mts').openResourceDatabase} */
export function openResourceDatabase(path, readOnly, python = process.env.GIS_HOST_PYTHON) {
  if (!isAbsolute(path)) throw new RangeError('Use an absolute GIS resource database path.')
  let pin
  let identity
  let scratch
  const suffixes = ['', '-wal', '-shm']
  let windowsFiles
  if (process.platform === 'win32') {
    if (readOnly && !lstatSync(path, { throwIfNoEntry: false })) return undefined
    requireWindowsPython(python)
    const { sid, present } = windowsPrivateStorage(python, { op: 'sqlite', path, create: !readOnly })
    if (!present) return undefined
    pin = pinPrivatePath(python, { path, sid, kind: 'sqlite' })
  } else if (readOnly) {
    identity = resourceDatabaseIdentity(path)
    if (!identity) return undefined
  }
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  let db
  function check(mode) {
    pin?.check(mode)
    if (identity && (resourceFile(path + '-journal') || !isDeepStrictEqual(identity, resourceDatabaseIdentity(path)))) {
      throw changedDatabase()
    }
    if (windowsFiles && (resourceFile(path + '-journal')
      || !isDeepStrictEqual(windowsFiles, suffixes.map(suffix => resourceFile(path + suffix))))) {
      throw changedDatabase()
    }
  }
  function close() {
    try {
      db?.close()
      pin?.check()
    } finally {
      try {
        pin?.release()
      } finally {
        if (scratch) rmSync(scratch, { recursive: true, force: true })
      }
    }
  }
  try {
    let source = path
    if (identity) {
      check()
      // SQLite can create WAL and SHM even on a read-only connection. Rebuild its index in private storage.
      scratch = mkdtempSync(join(tmpdir(), 'gis-broker-read-'))
      // Closing any descriptor for the source in this process would release SQLite's POSIX locks.
      const files = identity.wal ? [path, path + '-wal'] : [path]
      const copy = spawnSync('/bin/cp', ['-P', ...files, scratch], { stdio: 'ignore', env: {} })
      if (copy.error) throw copy.error
      source = join(scratch, basename(path))
      if (copy.status !== 0 || !resourceFile(source) || (identity.wal && !resourceFile(source + '-wal'))) {
        throw new Error('Could not copy the broker files for read-only inspection.')
      }
      check()
    } else if (readOnly) {
      windowsFiles = suffixes.map(suffix => resourceFile(path + suffix))
      if (!windowsFiles[0]) throw changedDatabase()
      check()
      const directory = join(tmpdir(), 'gis-broker-read-' + randomUUID())
      windowsPrivateStorage(python, { op: 'mkdir', path: directory })
      scratch = directory
      source = join(scratch, basename(path))
      for (const [i, suffix] of suffixes.entries()) {
        if (windowsFiles[i]) copyFileSync(path + suffix, source + suffix)
      }
      check()
    }
    db = new DatabaseSync(source, { readOnly })
    check()
    return { db, identity, check, close }
  } catch (error) {
    close()
    throw error
  }
}

/** @type {typeof import('./index.d.mts').resourceCapacity} */
export function resourceCapacity({ cpu, ram }) {
  return {
    cpuThreads: Math.min(cpu.availableCores, cpu.logicalCores, cpu.physicalCores ?? cpu.logicalCores),
    // Leave a quarter of physical RAM for the OS, host processes and native mappings.
    ramMiB: Math.min(ram.availableMiB, Math.floor(ram.totalMiB * 0.75)),
  }
}

/** @type {typeof import('./index.d.mts').resourceLeaseHealth} */
export function resourceLeaseHealth(row, cutoff) {
  if (row.state === 'quarantined') return 'quarantined'
  if (row.heartbeatAt > cutoff) return 'current'
  if (row.gpuBackend === null) {
    try {
      process.kill(row.ownerPid, 0)
    } catch (error) {
      // A missing owner cannot prove that its sandbox or container exited.
      if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return 'orphaned'
    }
  }
  return 'stale'
}

function readLeaseRows(path, python) {
  const connection = openResourceDatabase(path, true, python)
  if (!connection) return undefined
  const { db } = connection
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='exclusive_gpu_uuid'").get()) {
      throw new Error('Initialize the UUID resource broker before probing GPU availability.')
    }
    const rows = db.prepare(`SELECT lease_generation AS leaseGeneration, state, cpu_threads AS cpuThreads,
      ram_mib AS ramMiB, heartbeat_at AS heartbeatAt, owner_pid AS ownerPid, gpu_backend AS gpuBackend,
      gpu_device_uuid AS gpuDeviceUuid FROM resource_leases WHERE state <> 'settled' ORDER BY lease_generation`).all()
    connection.check()
    for (const row of rows) {
      if (!['reserved', 'running', 'quarantined'].includes(row.state)
        || ![row.leaseGeneration, row.cpuThreads, row.ramMiB, row.ownerPid].every(n => Number.isSafeInteger(n) && n > 0)
        || !Number.isSafeInteger(row.heartbeatAt)
        || (row.gpuDeviceUuid !== null && (typeof row.gpuDeviceUuid !== 'string' || !nvidiaId.test(row.gpuDeviceUuid)))) {
        throw new Error('Invalid resource lease.')
      }
    }
    return rows
  } finally {
    connection.close()
  }
}

/** @type {typeof import('./index.d.mts').readGpuLeases} */
export function readGpuLeases(python) {
  const rows = readLeaseRows(resourceBrokerReadPath(), python)
  return rows && gpuLeaseStatus(rows)
}

function brokerState(path, sample, python) {
  const unavailable = { availableRamMiB: null, totalRamMiB: null, totalCpuThreads: null, availableCpuThreads: null, leases: [] }
  try {
    const rows = readLeaseRows(path, python)
    if (!rows) return { summary: { ...unavailable, status: 'uninitialized', active: 0, quarantined: 0, lockedRamMiB: 0 } }
    const { cpuThreads: totalCpuThreads, ramMiB: totalRamMiB } = resourceCapacity(sample())
    const cutoff = Date.now() - 60_000
    let lockedRamMiB = 0
    let threads = 0
    let quarantined = 0
    const leases = rows.map(row => {
      const { leaseGeneration, state, cpuThreads, ramMiB } = row
      lockedRamMiB += ramMiB
      threads += cpuThreads
      if (state === 'quarantined') quarantined++
      return { leaseGeneration, state, cpuThreads, ramMiB, health: resourceLeaseHealth(row, cutoff) }
    })
    if (![lockedRamMiB, threads, totalRamMiB, totalCpuThreads].every(n => Number.isSafeInteger(n) && n >= 0)) {
      throw new Error('Invalid resource totals.')
    }
    const availableRamMiB = Math.max(0, totalRamMiB - lockedRamMiB)
    const status = availableRamMiB > 0 ? 'ready' : quarantined ? 'quarantine_blocked' : 'busy'
    return { summary: { status, active: leases.length, quarantined, availableRamMiB, lockedRamMiB, totalRamMiB,
      availableCpuThreads: Math.max(0, totalCpuThreads - threads), totalCpuThreads, leases }, gpuLeases: gpuLeaseStatus(rows) }
  } catch (error) {
    // Neither capacity nor device availability is known. SQLite and filesystem errors can contain private paths.
    return { summary: { ...unavailable, status: 'read_error', active: null, quarantined: null, lockedRamMiB: null } }
  }
}

/** @type {typeof import('./index.d.mts').readResourceBrokerSummary} */
export function readResourceBrokerSummary(path = resourceBrokerReadPath(), sample = probeHostResources, python) {
  return brokerState(path, sample, python).summary
}

/** @type {typeof import('./index.d.mts').readHardwareLeases} */
export function readHardwareLeases(sample = probeHostResources, python) {
  const { summary, gpuLeases } = brokerState(resourceBrokerReadPath(), sample, python)
  const { status, active, quarantined, availableRamMiB, lockedRamMiB } = summary
  return { broker: { status, active, quarantined, availableRamMiB, lockedRamMiB }, ...gpuLeases && { gpuLeases } }
}

/** @type {typeof import('./index.d.mts').probeHardwareProfile} */
export function probeHardwareProfile(options = {}, host = local) {
  const mode = options.mode ?? process.env.GIS_SANDBOX_MODE ?? (host.os === 'linux' ? 'L1_BWRAP' : 'L1_OCI')
  const engine = options.engine ?? process.env.GIS_OCI_ENGINE ?? 'docker'
  if (!['L1_BWRAP', 'L1_OCI'].includes(mode) || !['docker', 'podman'].includes(engine)) {
    throw Object.assign(new Error('Set GIS_SANDBOX_MODE and GIS_OCI_ENGINE to a supported deployment.'), { code: 'HARDWARE_PROBE_CONFIG' })
  }
  const resources = hostResources(host)
  const bwrap = bwrapReady(host)
  const runOci = ociCommand(engine, host)
  const oci = runOci?.(cpuImage, '/usr/bin/python3', cpuCode) === smoke
  const { detected, devices } = cudaInventory(host)
  const occupancy = readHardwareLeases(() => resources, host.hostPython)
  const gpuLeases = options.gpuLeases ?? occupancy.gpuLeases
  const gpuImage = gpuImages.get(host.arch)
  const runnableDevices = []
  if (mode === 'L1_OCI' && runOci && gpuImage && occupancy.broker.status !== 'read_error') {
    const deadline = performance.now() + 5000
    for (const device of devices) {
      if (performance.now() >= deadline) break
      if (gpuLeases && (gpuLeases.busyGpuUuids.includes(device.uuid) || gpuLeases.quarantinedGpuUuids.includes(device.uuid))) continue
      if (device.migEnabled && !device.uuid.startsWith('MIG-')) continue
      const report = json(runOci(gpuImage, '/opt/python/bin/python3.12', cudaCode, device.uuid))
      if (!Array.isArray(report) || report.length !== 2 || !report.every(Number.isSafeInteger)) continue
      const [free, total] = report
      if (free < 0 || total <= 0 || free > total) continue
      device.totalVramMiB = total
      device.freeVramMiB = free
      const isolationTier = device.uuid.startsWith('MIG-') ? 'hw_mig' : gpuLeases ? 'exclusive_uuid' : 'shared_soft'
      runnableDevices.push({ uuid: device.uuid, isolationTier })
    }
  }
  const rocm = host.os === 'darwin' ? { detected: false, devices: [] } : rocmInventory(host)
  const mps = mpsInventory(host)
  const cpuReady = mode === 'L1_BWRAP' ? bwrap : oci
  return {
    ...gpuLeases ? { gpuLeases: { ...gpuLeases, exclusiveReadyGpuUuids: runnableDevices
      .filter(row => row.isolationTier === 'exclusive_uuid').map(row => row.uuid) } } : {},
    ...resources, broker: occupancy.broker, sandbox: { mode, bwrap, oci, gpuPassthrough: runnableDevices.length > 0 },
    backends: {
      cuda: gpuCapability(detected, devices, runnableDevices, mode === 'L1_BWRAP'
        ? 'The GIS bwrap worker exposes no GPU devices.'
        : gpuImage ? 'CUDA passthrough is unverified. Check the local engine, pinned GIS GPU image and UUID passthrough.'
          : 'No GIS GPU image is pinned for this host architecture (UNSUPPORTED_ARCH_IMAGE).',
      'No NVIDIA CUDA device was reported by the host driver.'),
      rocm: gpuCapability(rocm.detected, rocm.devices, [], 'The GIS sandbox has no ROCm worker.',
        'No AMD ROCm device was reported by the host driver.'),
      mps: gpuCapability(mps, [], [], 'Metal was detected on macOS. The Linux GIS sandbox cannot run MPS.',
        'No Metal-capable macOS GPU was reported.'),
      cpu: { detected: true, runnableInSandbox: cpuReady, isolationTier: cpuReady ? 'cpu_only' : 'unavailable',
        devices: [], runnableDevices: [], ...cpuReady ? {} : { reason: `The ${mode} CPU smoke test did not pass.` } },
    },
  }
}

/** @type {typeof import('./index.d.mts').probeHardwareProfileAsync} */
export async function probeHardwareProfileAsync(signal) {
  signal.throwIfAborted()
  const profile = await new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: 'gis-hardware-profile', execArgv: [] })
    let result
    worker.on('message', value => { result = value })
    worker.once('error', reject)
    worker.once('exit', code => {
      if (code === 0 && result) resolve(result)
      else reject(new Error('GIS hardware probe exited without a profile.'))
    })
  })
  signal.throwIfAborted()
  return profile
}

if (!isMainThread && workerData === 'gis-hardware-profile') {
  parentPort.postMessage(probeHardwareProfile())
}

/** @type {typeof import('./index.d.mts').adviseHardware} */
export function adviseHardware(profile, { workload = 'cpu', minVramMiB = 0 } = {}) {
  const { cpu, ram, backends } = profile
  const requestedGpu = workload !== 'cpu'
  const candidates = requestedGpu ? ['cuda', 'rocm', 'mps'].flatMap(backend => {
    const capability = backends[backend]
    if (!capability.runnableInSandbox) return []
    return capability.runnableDevices.flatMap(({ uuid, isolationTier }) => {
      const device = capability.devices.find(row => row.uuid === uuid)
      if (!device || device.freeVramMiB < Math.max(1, minVramMiB) || (workload === 'arbitrary-gpu' && isolationTier !== 'hw_mig')) return []
      return [{ backend, uuid, isolationTier, free: device.freeVramMiB }]
    })
  }) : []
  const gpu = candidates.sort((a, b) => tierRank[b.isolationTier] - tierRank[a.isolationTier] || b.free - a.free)[0]
  const cpuReady = backends.cpu.runnableInSandbox
  const cores = Math.min(cpu.logicalCores, cpu.availableCores, cpu.physicalCores ?? cpu.logicalCores)
  const recommendedBackend = gpu?.backend ?? (cpuReady ? 'cpu' : null)
  return {
    ...profile.gpuLeases ? { gpuLeases: profile.gpuLeases } : {},
    recommendedBackend, isolationTier: gpu?.isolationTier ?? (cpuReady ? 'cpu_only' : 'unavailable'),
    gpuEligible: gpu !== undefined,
    ...gpu ? { gpuDeviceUuid: gpu.uuid } : requestedGpu ? {
      fallbackReason: workload === 'arbitrary-gpu'
        ? 'Arbitrary GPU workloads require a verified MIG instance with sufficient free VRAM.'
        : 'No verified sandbox GPU meets the requested VRAM budget.',
    } : !cpuReady ? { fallbackReason: backends.cpu.reason } : {},
    threadBudgets: { OMP_NUM_THREADS: cores, OPENBLAS_NUM_THREADS: 1, GDAL_NUM_THREADS: 1 },
    memoryCapMiB: Math.min(ram.availableMiB, sandboxMemoryMiB),
  }
}

/** @type {typeof import('./index.d.mts').hardwareGuidance} */
export function hardwareGuidance(profile) {
  const state = ({ detected, runnableInSandbox, isolationTier, reason }) => ({
    detected, runnableInSandbox, isolationTier, ...reason ? { reason: reason.slice(0, 160) } : {},
  })
  return {
    backends: { cuda: state(profile.backends.cuda), rocm: state(profile.backends.rocm),
      mps: state(profile.backends.mps), cpu: state(profile.backends.cpu) },
    ...profile.broker && { broker: profile.broker },
    logicalCores: profile.cpu.logicalCores, availableRamMiB: profile.ram.availableMiB,
    reviewedWorkload: adviseHardware(profile, { workload: 'reviewed-gpu' }),
  }
}
