import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { test } from 'node:test'
import './isolated-broker.mjs'
import {
  adviseHardware, hardwareGuidance, linuxMemoryHeadroomMiB, probeHardwareProfile, probeHardwareProfileAsync,
  probeHostResources,
} from '../hardware/index.mjs'

const MiB = 2 ** 20

test('exclusive inventory combines MemAvailable and the process cgroup on each sample', t => {
  if (process.platform !== 'linux') {
    assert.equal(probeHostResources(true).executionAvailableMiB, null)
    return
  }
  const files = {
    '/proc/meminfo': 'MemFree: 1024 kB\nMemAvailable: 5242880 kB\n',
    '/proc/self/cgroup': '0::/job',
    '/proc/self/mountinfo': '25 1 0:1 / /cg rw - cgroup2 cgroup rw',
    '/cg/job/memory.max': String(3072 * MiB),
    '/cg/job/memory.current': String(2048 * MiB),
    '/cg/memory.max': 'max',
  }
  const read = fs.readFileSync
  const mock = t.mock.method(fs, 'readFileSync', (path, options) => files[path] ?? read(path, options))
  syncBuiltinESMExports()
  t.after(() => {
    mock.mock.restore()
    syncBuiltinESMExports()
  })
  const { ram, executionAvailableMiB } = probeHostResources(true)
  assert.equal(ram.availableMiB, Math.min(5120, ram.totalMiB))
  assert.equal(executionAvailableMiB, Math.min(1024, ram.availableMiB))
  files['/cg/job/memory.max'] = 'max'
  assert.equal(probeHostResources(true).executionAvailableMiB, ram.availableMiB)
  files['/proc/meminfo'] = 'MemFree: 1024 kB\n'
  assert.equal(probeHostResources(true).executionAvailableMiB, null)
  assert.equal(probeHostResources().executionAvailableMiB, undefined)
})

test('v2 headroom takes the tightest visible ancestor, skips max and rounds down after subtraction', () => {
  const files = {
    '/proc/self/cgroup': '0::/user.slice/session/jobs/worker\n',
    '/proc/self/mountinfo': [
      '24 1 0:1 /user.slice/session /short rw - cgroup2 cgroup rw',
      '25 1 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw',
    ].join('\n'),
    '/sys/fs/cgroup/user.slice/session/jobs/worker/memory.max': String(12 * 1024 * MiB),
    '/sys/fs/cgroup/user.slice/session/jobs/worker/memory.current': String(100 * MiB),
    '/sys/fs/cgroup/user.slice/session/jobs/memory.max': 'max\n',
    '/sys/fs/cgroup/user.slice/session/memory.max': 'max',
    '/sys/fs/cgroup/user.slice/memory.max': String(8192 * MiB),
    '/sys/fs/cgroup/user.slice/memory.current': String(3072 * MiB + 1),
  }
  const read = path => files[path]
  assert.equal(linuxMemoryHeadroomMiB(14000, read), 5119)
  assert.equal(linuxMemoryHeadroomMiB(4096, read), 4096)
  files['/sys/fs/cgroup/user.slice/memory.current'] = String(9000 * MiB)
  assert.equal(linuxMemoryHeadroomMiB(14000, read), 0)
  files['/sys/fs/cgroup/user.slice/memory.max'] = 'max'
  assert.equal(linuxMemoryHeadroomMiB(14000, read), 12188)
  files['/sys/fs/cgroup/user.slice/session/jobs/worker/memory.max'] = 'max'
  assert.equal(linuxMemoryHeadroomMiB(14000, read), 14000)
})

test('v2 checks a delegated mount root and refuses incomplete or inaccessible limits', () => {
  const files = {
    '/proc/self/cgroup': '0::/tenant/job',
    '/proc/self/mountinfo': '25 1 0:1 /tenant /group\\040tree rw - cgroup2 cgroup rw',
    '/group tree/job/memory.max': 'max',
    '/group tree/memory.max': String(8192 * MiB),
    '/group tree/memory.current': String(1024 * MiB),
  }
  const read = path => files[path]
  assert.equal(linuxMemoryHeadroomMiB(10000, read), 7168)
  for (const bad of ['invalid', '-1', '', undefined]) {
    files['/group tree/memory.current'] = bad
    assert.equal(linuxMemoryHeadroomMiB(10000, read), null)
  }
  delete files['/group tree/memory.max']
  assert.equal(linuxMemoryHeadroomMiB(10000, read), null)
  files['/proc/self/cgroup'] = '0::/other'
  assert.equal(linuxMemoryHeadroomMiB(10000, read), null)
  assert.equal(linuxMemoryHeadroomMiB(10000, () => { throw Object.assign(new Error(), { code: 'EACCES' }) }), null)
})

test('hybrid Linux follows the v1 memory controller and handles its unlimited sentinel', () => {
  const files = {
    '/proc/self/cgroup': '0::/unified\n3:memory:/batch/job\n',
    '/proc/self/mountinfo': [
      '24 1 0:1 / /unified rw - cgroup2 cgroup rw',
      '25 1 0:2 / /legacy rw - cgroup cgroup rw,memory',
    ].join('\n'),
    '/legacy/batch/job/memory.limit_in_bytes': '9223372036854771712',
    '/legacy/batch/job/memory.usage_in_bytes': '1024',
    '/legacy/batch/memory.limit_in_bytes': String(7000 * MiB),
    '/legacy/batch/memory.usage_in_bytes': String(2000 * MiB),
    '/legacy/memory.limit_in_bytes': '-1',
  }
  assert.equal(linuxMemoryHeadroomMiB(9000, path => files[path]), 5000)
})

const first = 'GPU-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
const second = 'GPU-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const mig = 'MIG-cccccccc-cccc-cccc-cccc-cccccccccccc'
const id = 'e'.repeat(64)
const signature = profile => Object.fromEntries(Object.entries(profile.backends)
  .map(([backend, row]) => [backend, [row.detected, row.runnableInSandbox, row.isolationTier]]))

function host(os, options = {}) {
  const calls = []
  let device
  return {
    os, arch: os === 'darwin' ? 'arm64' : 'x64', calls,
    resources: () => ({
      cpu: { logicalCores: 12, physicalCores: 6, availableCores: 4, platform: os, arch: 'arm64' },
      ram: { totalMiB: 8192, availableMiB: 1200 },
    }),
    run(command, ...args) {
      calls.push([command, ...args])
      if (command === '/usr/bin/bwrap') return options.bwrap ? 'gis-hardware-ok' : null
      if (command === 'nvidia-smi') {
        if (!options.cuda) return null
        if (args[0] === '-L') return `GPU 4: Second (UUID: ${first})\nGPU 8: First (UUID: ${second})\n  MIG worker (UUID: ${mig})`
        return `${first}, Second, 3600, 2600, Disabled, 8.6\n${second}, First, 9900, 8800, Enabled, 9.0`
      }
      if (command === 'rocm-smi' && options.rocm) return JSON.stringify({ card3: {
        'Unique ID': '0x76543210fedcba98', 'Card Series': 'AMD sample', 'VRAM Total Memory (B)': 200 * 2 ** 20,
        'VRAM Total Used Memory (B)': 20 * 2 ** 20,
      } })
      if (command === '/usr/sbin/system_profiler' && options.mps) {
        return JSON.stringify({ SPDisplaysDataType: [{ spdisplays_metal: 'spdisplays_supported' }] })
      }
      if (command === 'docker' || command === 'podman') {
        const [operation] = args[0] === '--remote=false' ? args.slice(1) : args
        if (operation === 'context') return options.endpoint ?? 'unix:///tmp/engine.sock'
        if (operation === 'info') return options.oci ? 'linux' : null
        if (operation === 'create') {
          device = args.find(arg => arg.startsWith('--gpus=') || arg.startsWith('--device='))
          return id
        }
        if (operation === 'start') {
          if (!device) return 'gis-hardware-ok'
          if (device.endsWith(mig)) return '[4000, 4500]'
          return options.shared ? '[2500, 3600]' : null
        }
        if (operation === 'rm') return options.cleanupFailed ? null : args.at(-1)
      }
      return null
    },
  }
}

test('Linux bwrap reports detected CUDA and ROCm separately from runnable CPU', () => {
  const native = host('linux', { bwrap: true, oci: true, cuda: true, rocm: true })
  const profile = probeHardwareProfile({ mode: 'L1_BWRAP', engine: 'docker' }, native)
  assert.deepEqual(signature(profile), {
    cuda: [true, false, 'unavailable'], rocm: [true, false, 'unavailable'],
    mps: [false, false, 'unavailable'], cpu: [true, true, 'cpu_only'],
  })
  assert.deepEqual(profile.sandbox, { mode: 'L1_BWRAP', bwrap: true, oci: true, gpuPassthrough: false })
  assert.equal(profile.backends.rocm.devices[0].freeVramMiB, 180)
  assert.ok(native.calls.every(args => !args.some(arg => arg.startsWith('--gpus='))))
  assert.match(profile.backends.cuda.reason, /bwrap/)
  assert.equal(adviseHardware(profile, { workload: 'reviewed-gpu' }).recommendedBackend, 'cpu')
})

test('the shared CPU smoke emits its marker only on a supported Python version', { skip: process.platform !== 'linux' }, () => {
  const native = host('linux', { bwrap: true, oci: true })
  probeHardwareProfile({ mode: 'L1_BWRAP', engine: 'docker' }, native)
  const bwrap = native.calls.find(([command]) => command === '/usr/bin/bwrap')
  const oci = native.calls.find(([command, action]) => command === 'docker' && action === 'create')
  assert.equal(bwrap.at(-1), oci.at(-1))
  const run = version => spawnSync('python3', ['-IB', '-c', 'import sys; sys.version_info = ' + version + '; ' + oci.at(-1)],
    { encoding: 'utf8' })
  const supported = run('(3, 13)')
  assert.equal(supported.status, 0)
  assert.equal(supported.stdout.trim(), 'gis-hardware-ok')
  const unsupported = run('(3, 12)')
  assert.equal(unsupported.status, 1)
  assert.equal(unsupported.stdout, '')
})

test('OCI validates UUID-specific shared and MIG CUDA, without exposing the MIG parent', () => {
  const vm = host('win32', { oci: true, cuda: true, shared: true })
  const profile = probeHardwareProfile({ mode: 'L1_OCI', engine: 'docker' }, vm)
  assert.deepEqual(signature(profile), {
    cuda: [true, true, 'hw_mig'], rocm: [false, false, 'unavailable'],
    mps: [false, false, 'unavailable'], cpu: [true, true, 'cpu_only'],
  })
  assert.deepEqual(profile.backends.cuda.devices.map(row => row.uuid), [first, second, mig])
  assert.deepEqual(profile.backends.cuda.runnableDevices, [
    { uuid: first, isolationTier: 'shared_soft' }, { uuid: mig, isolationTier: 'hw_mig' },
  ])
  const launches = vm.calls.filter(([, operation]) => operation === 'create')
  assert.equal(launches.length, 3)
  assert.deepEqual(launches.flat().filter(arg => arg.startsWith('--gpus=')),
    ['--gpus=device=' + first, '--gpus=device=' + mig])
  for (const args of launches) {
    for (const option of ['--network=none', '--pull=never', '--read-only']) assert.ok(args.includes(option))
  }
  assert.equal(adviseHardware(profile, { workload: 'arbitrary-gpu', minVramMiB: 3000 }).gpuDeviceUuid, mig)
  assert.equal(adviseHardware(profile, { workload: 'arbitrary-gpu', minVramMiB: 4100 }).recommendedBackend, 'cpu')
  assert.deepEqual(adviseHardware(profile).threadBudgets, { OMP_NUM_THREADS: 4, OPENBLAS_NUM_THREADS: 1, GDAL_NUM_THREADS: 1 })
  assert.equal(adviseHardware(profile).memoryCapMiB, 1200)
  assert.ok(!JSON.stringify(hardwareGuidance(profile)).includes(second))
})

test('attested exclusive UUID can place reviewed work but arbitrary code requires verified MIG', () => {
  const vm = host('linux', { oci: true, cuda: true, shared: true })
  const profile = probeHardwareProfile({ mode: 'L1_OCI', engine: 'podman' }, vm)
  assert.equal(vm.calls.some(args => args.includes('--device=nvidia.com/gpu=' + first)), true)
  profile.backends.cuda.runnableDevices = [{ uuid: first, isolationTier: 'exclusive_uuid' }]
  profile.backends.cuda.isolationTier = 'exclusive_uuid'
  assert.equal(adviseHardware(profile, { workload: 'reviewed-gpu' }).isolationTier, 'exclusive_uuid')
  assert.equal(adviseHardware(profile, { workload: 'arbitrary-gpu' }).isolationTier, 'cpu_only')
})

test('Metal stays unavailable in the macOS Linux VM and remote engines never start probes', () => {
  const mac = host('darwin', { mps: true, oci: true, endpoint: 'ssh://example.invalid' })
  const profile = probeHardwareProfile({ mode: 'L1_OCI', engine: 'docker' }, mac)
  assert.deepEqual(signature(profile), {
    cuda: [false, false, 'unavailable'], rocm: [false, false, 'unavailable'],
    mps: [true, false, 'unavailable'], cpu: [true, false, 'unavailable'],
  })
  assert.match(profile.backends.mps.reason, /Metal/)
  assert.equal(adviseHardware(profile).recommendedBackend, null)
  assert.ok(mac.calls.every(([, operation]) => operation !== 'create'))
})

test('GPU discovery with a failed container compute check keeps UUIDs in the host inventory', () => {
  const vm = host('win32', { oci: true, cuda: true })
  // A container without CUDA support returns no measurement for every UUID.
  const run = vm.run
  let gpu = false
  vm.run = (command, ...args) => {
    if (args[0] === 'create') gpu = args.some(arg => arg.startsWith('--gpus='))
    const result = run(command, ...args)
    return args[0] === 'start' && gpu ? null : result
  }
  const profile = probeHardwareProfile({ mode: 'L1_OCI', engine: 'docker' }, vm)
  assert.deepEqual(signature(profile).cuda, [true, false, 'unavailable'])
  assert.equal(profile.backends.cuda.devices.length, 3)
  assert.equal(profile.sandbox.gpuPassthrough, false)
  assert.match(profile.backends.cuda.reason, /unverified/)
  assert.throws(() => probeHardwareProfile({ mode: 'L1_OCI', engine: 'docker' },
    host('linux', { oci: true, cleanupFailed: true })), { code: 'HARDWARE_PROBE_CLEANUP' })
})

test('the asynchronous probe stops on cancellation and reports invalid deployment configuration', async () => {
  await assert.rejects(probeHardwareProfileAsync(AbortSignal.abort()), { name: 'AbortError' })
  const previousMode = process.env.GIS_SANDBOX_MODE
  process.env.GIS_SANDBOX_MODE = 'invalid-mode'
  try {
    await assert.rejects(probeHardwareProfileAsync(new AbortController().signal), /supported deployment/)
  } finally {
    if (previousMode === undefined) delete process.env.GIS_SANDBOX_MODE
    else process.env.GIS_SANDBOX_MODE = previousMode
  }
})

test('broker-backed CUDA advice excludes busy and quarantined UUIDs before launching probes', () => {
  const vm = host('linux', { oci: true, cuda: true, shared: true })
  const gpuLeases = { busyGpuUuids: [mig], quarantinedGpuUuids: [second], exclusiveReadyGpuUuids: [] }
  const options = { mode: 'L1_OCI', engine: 'docker', gpuLeases }
  const profile = probeHardwareProfile(options, vm)
  const advice = adviseHardware(profile, { workload: 'reviewed-gpu' })
  assert.equal(advice.gpuDeviceUuid, first)
  assert.equal(advice.isolationTier, 'exclusive_uuid')
  assert.deepEqual(advice.gpuLeases.exclusiveReadyGpuUuids, [first])
  assert.deepEqual(advice.gpuLeases.quarantinedGpuUuids, [second])
  assert.equal(adviseHardware(profile, { workload: 'arbitrary-gpu' }).gpuEligible, false)
  assert.deepEqual(vm.calls.flat().filter(arg => arg.startsWith('--gpus=')), ['--gpus=device=' + first])
  vm.calls.length = 0
  const blocked = probeHardwareProfile({ ...options, gpuLeases: { ...gpuLeases, quarantinedGpuUuids: [first] } }, vm)
  assert.equal(hardwareGuidance(blocked).reviewedWorkload.gpuEligible, false)
  assert.deepEqual(blocked.gpuLeases.exclusiveReadyGpuUuids, [])
  assert.equal(vm.calls.flat().some(arg => arg.startsWith('--gpus=')), false)
})
