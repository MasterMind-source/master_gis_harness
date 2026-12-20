/** Staged transfers, scratch accounting and physical versus virtual worker limits. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream, watch } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { ResourceBroker, resolveSandboxBudget, runStaged, withSandbox, withWorkflowSandbox } from '../src/index.ts'
import { StagedOutput } from '../src/staged-output.ts'

const MiB = 2 ** 20
const GiB = 2 ** 30
const native = { skip: process.platform !== 'linux' || process.env.GIS_SANDBOX_MODE === 'L1_OCI' }

async function setup(t, program = '') {
  const dir = await mkdtemp(join(import.meta.dirname, '.staging-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const host = { cpu: { logicalCores: 8, availableCores: 8 }, ram: { totalMiB: 15710, availableMiB: 15710 } }
  const broker = new ResourceBroker(join(dir, 'broker.sqlite'), () => host)
  t.after(() => broker.close())
  const root = join(dir, 'root')
  const output = join(dir, 'handoff')
  const worker = join(dir, 'worker.py')
  await mkdir(root)
  await mkdir(output)
  await writeFile(worker, program)
  const spec = { root, worker, inputs: [], inputBytes: 1, outputBytes: 192 * MiB, stdoutBytes: 1024,
    governance: { broker }, memoryTierGiB: 1 }
  return { output, spec, broker }
}

const raster = `from pathlib import Path
with Path('/output/grid').open('wb') as file:
    file.truncate(160 << 20)
print('ready')
`

test('runStaged transfers 160 MiB through verified chunks and keeps stdout separate', native, async t => {
  const { output, spec } = await setup(t, raster)
  const start = process.memoryUsage().arrayBuffers
  let peak = start
  const sample = setInterval(() => { peak = Math.max(peak, process.memoryUsage().arrayBuffers) }, 5)
  try {
    assert.equal(await runStaged({ ...spec, output }, AbortSignal.timeout(30000)), 'ready\n')
  } finally {
    clearInterval(sample)
  }
  t.diagnostic('Peak additional sampled ArrayBuffer bytes: ' + (peak - start))
  assert(peak - start < 16 * MiB, 'staging retained a large payload in Node buffers')
  const target = join(output, 'grid')
  assert.equal((await lstat(target)).size, 160 * MiB)
  const actual = createHash('sha256')
  for await (const part of createReadStream(target)) actual.update(part)
  const expected = createHash('sha256')
  const block = Buffer.alloc(MiB)
  for (let i = 0; i < 160; i++) expected.update(block)
  assert.equal(actual.digest('hex'), expected.digest('hex'))
  assert.deepEqual(await readdir(spec.root), [])
})

test('failed hash, existing target and symlinks roll back only newly created files', async t => {
  const { spec, output } = await setup(t)
  const entry = { bytes: 4, sha256: createHash('sha256').update('data').digest('hex') }
  for (const file of ['a', 'b']) await writeFile(join(spec.root, file), 'data')
  async function attempt(code, b = entry, dir = output, reserved) {
    const transfer = new StagedOutput(dir, reserved)
    try {
      await assert.rejects(async () => {
        await transfer.prepare()
        await transfer.copy(spec.root, reserved ? { b } : { a: entry, b }, AbortSignal.timeout(3000))
      }, { code })
    } finally { await transfer.settle(false) }
  }
  await attempt('OUTPUT_CHANGED', { ...entry, sha256: '0'.repeat(64) })
  assert.deepEqual(await readdir(output), [])
  const target = join(output, 'b')
  await writeFile(target, 'owner')
  await attempt('EEXIST')
  assert.equal(await readFile(target, 'utf8'), 'owner')
  assert.deepEqual(await readdir(output), ['b'])
  await rm(target)
  await symlink(join(spec.root, 'b'), target)
  await attempt('EEXIST')
  await attempt('OUTPUT_CHANGED', entry, output, target)
  assert.equal(await readFile(target, 'utf8'), 'data')
  const alias = output + '-alias'
  await symlink(output, alias, 'dir')
  await attempt('PATH_DENIED', entry, alias)
})

test('a replaced reservation cannot redirect a transfer to another empty file', async t => {
  const { spec, output } = await setup(t)
  const path = join(output, 'grid')
  await writeFile(path, '')
  const transfer = new StagedOutput(output, path)
  await transfer.prepare()
  await rename(path, path + '.original')
  await writeFile(path, '')
  await writeFile(join(spec.root, 'grid'), 'data')
  const entry = { bytes: 4, sha256: createHash('sha256').update('data').digest('hex') }
  try {
    await assert.rejects(transfer.copy(spec.root, { grid: entry }, AbortSignal.timeout(3000)), { code: 'OUTPUT_CHANGED' })
  } finally { await transfer.settle(false) }
  assert.equal((await lstat(path)).size, 0)
})

for (const reserved of [true, false]) {
  test('mid-transfer ' + (reserved ? 'workflow timeout restores an empty reservation' : 'cancellation removes the new file'), native, async t => {
    const { spec, output, broker } = await setup(t, raster)
    const file = join(output, 'grid')
    if (reserved) await writeFile(file, '', { flag: 'wx' })
    const before = reserved && await lstat(file)
    const controller = new AbortController()
    const watcher = watch(output, (event, name) => {
      if (event !== 'change' || name !== 'grid') return
      if (reserved) controller.abort(new DOMException('Deadline reached', 'TimeoutError'))
      else controller.abort()
    })
    t.after(() => watcher.close())
    const deadline = AbortSignal.timeout(30000)
    const invoke = () => runStaged({ ...spec, output, ...(reserved && { reserved: file }) },
      reserved ? deadline : AbortSignal.any([controller.signal, deadline]))
    const budget = { maxCpuThreads: 1, maxRamMiB: 1024, maxWallClockSec: 30, allowGpu: false }
    await assert.rejects(reserved ? withWorkflowSandbox({ runId: 'timeout', signal: controller.signal, budget }, invoke)
      : invoke(), { name: reserved ? 'TimeoutError' : 'AbortError' })
    assert(controller.signal.aborted)
    if (reserved) {
      const after = await lstat(file)
      assert.equal(after.ino, before.ino)
      assert.equal(after.size, 0)
    } else assert.deepEqual(await readdir(output), [])
    assert.deepEqual(await readdir(spec.root), [])
    assert.deepEqual(broker.getBrokerSnapshot().leases, [])
  })
}

test('scratch admits a real file above 64 MiB even with a small final output budget', native, async t => {
  const { spec } = await setup(t, `from pathlib import Path
import os
tmp = Path('/tmp')
assert (tmp.stat().st_mode & 0o777) == 0o700
assert tmp.stat().st_uid == os.getuid()
assert not list(tmp.iterdir())
with (tmp / 'grid').open('wb') as file:
    for i in range(66):
        file.write(b'x' * (1 << 20))
print('done')
`)
  await withSandbox({ ...spec, stagingBytes: 68 * MiB, outputBytes: 128 }, AbortSignal.timeout(15000), async job => {
    for (let i = 0; i < 2; i++) assert.equal((await job.run({})).stdout, 'done\n')
  })
  assert.deepEqual(await readdir(spec.root), [])
})

for (const wait of [0, 30]) {
  test('aggregate tmp quota stops multiple files and cleans up, wait=' + wait, native, async t => {
    const { spec } = await setup(t, `from pathlib import Path
import time
for name in ('a', 'b'):
    (Path('/tmp') / name).write_bytes(b'x' * 600000)
time.sleep(${wait})
`)
    await assert.rejects(withSandbox({ ...spec, stagingBytes: MiB }, AbortSignal.timeout(5000), job => job.run({})),
      { code: 'STAGING_LIMIT' })
    assert.deepEqual(await readdir(spec.root), [])
  })
}

test('tiered native mappings leave physical RAM and cache grants unchanged', native, async t => {
  const { spec, broker } = await setup(t, `import os, resource, json
print(json.dumps([resource.getrlimit(resource.RLIMIT_AS), os.environ['GDAL_CACHEMAX']]))
`)
  for (const tier of [1, 2, 4]) {
    const limits = resolveSandboxBudget({ memoryTierGiB: tier })
    assert.deepEqual(limits, { memoryBytes: tier * GiB, nativeAddressSpaceBytes: (tier + 1) * GiB, stagingBytes: tier * GiB * 2 })
    await withSandbox({ ...spec, memoryTierGiB: tier }, AbortSignal.timeout(5000), async job => {
      assert.equal(broker.getBrokerSnapshot().leases[0].ramMiB, tier * 1024)
      assert.deepEqual(JSON.parse((await job.run({})).stdout), [Array(2).fill(limits.nativeAddressSpaceBytes), String(128 * tier)])
    })
  }
})

test('tier requests respect explicit caps, host headroom and invalid limits', async t => {
  const { broker, spec } = await setup(t)
  assert.deepEqual(resolveSandboxBudget({}), { memoryBytes: 2 * GiB, nativeAddressSpaceBytes: 2 * GiB, stagingBytes: 4 * GiB })
  assert.deepEqual(resolveSandboxBudget({ memoryTierGiB: 4, memoryBytes: 3 * GiB }, GiB),
    { memoryBytes: GiB, nativeAddressSpaceBytes: 2 * GiB, stagingBytes: 2 * GiB })
  for (const invalid of [{ memoryTierGiB: 3 }, { stagingBytes: 0 }, { stagingBytes: 1.2 }, { memoryBytes: -1 }]) {
    await assert.rejects(withSandbox({ ...spec, ...invalid }, AbortSignal.timeout(3000), assert.fail), { code: 'CONFIG' })
  }
  const request = broker.estimate('standard', { ramMiB: 4096 })
  const leases = [broker.reserve(request), broker.reserve(request)]
  assert(leases.every(lease => lease.ok))
  assert.equal(broker.reserve(request).code, 'RESOURCE_BUSY')
  for (const lease of leases) broker.settle(lease.leaseId, lease.leaseGeneration, 'cancelled')
})
