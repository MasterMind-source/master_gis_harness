/** Exercise scientific admission through the Node entry and the Python staging protocol. */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ResourceBroker, withSandbox, withWorkflowSandbox } from '../src/index.ts'

const GiB = 2 ** 30

test('6 GiB scientific workers require the exact grant, OCI mode and live headroom', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gis-scientific-memory-'))
  let executionAvailableMiB = 7167
  const broker = new ResourceBroker(join(root, 'broker.sqlite'), () => ({
    cpu: { logicalCores: 8, availableCores: 8 },
    ram: { totalMiB: 16384, availableMiB: 8192 }, executionAvailableMiB,
  }))
  const previousMode = process.env.GIS_SANDBOX_MODE
  t.after(async () => {
    if (previousMode === undefined) delete process.env.GIS_SANDBOX_MODE
    else process.env.GIS_SANDBOX_MODE = previousMode
    broker.close()
    await rm(root, { recursive: true, force: true })
  })
  const spec = {
    root, worker: join(import.meta.dirname, 'worker.py'), image: 'sci', inputs: [],
    inputBytes: 1, outputBytes: 1024, stdoutBytes: 1024, memoryTierGiB: 6, governance: { broker },
  }
  const signal = AbortSignal.timeout(15_000)
  function run(maxRamMiB, overrides, inspect = assert.fail) {
    const budget = { maxCpuThreads: 1, maxRamMiB, maxWallClockSec: 10, allowGpu: true }
    return withWorkflowSandbox({ budget, runId: 'science', signal }, () => withSandbox({ ...spec, ...overrides }, signal, inspect))
  }

  process.env.GIS_SANDBOX_MODE = 'L1_OCI'
  await assert.rejects(run(6143), { code: 'CONFIG', cause: new RangeError('The scientific tier requires a full 6144 MiB grant.') })
  await assert.rejects(run(6144, { memoryBytes: 4 * GiB }), { code: 'CONFIG' })
  await assert.rejects(run(6144, { memoryTierGiB: undefined, memoryBytes: 6 * GiB }), { code: 'CONFIG' })
  await assert.rejects(run(6144, { image: 'gis-oci-cpu' }), { code: 'CONFIG' })
  await assert.rejects(run(6144, { image: undefined }), { code: 'CONFIG' })
  await assert.rejects(run(6144, { image: 'gis-oci-gpu' }), { code: 'BLOCKED_NO_HW_VRAM_ISOLATION' })
  await assert.rejects(run(6144, { image: 'gis-oci-cpu', memoryTierGiB: undefined, memoryBytes: 5 * GiB }), { code: 'CONFIG' })
  for (const mode of ['L0_NATIVE', 'L1_BWRAP']) {
    process.env.GIS_SANDBOX_MODE = mode
    await assert.rejects(run(6144), { code: 'CONFIG' })
  }
  delete process.env.GIS_SANDBOX_MODE
  await assert.rejects(run(6144), error => error.code === 'RESOURCE_BUSY' && error.denial?.reason === 'RAM_HEADROOM')
  assert.deepEqual(broker.getBrokerSnapshot().leases, [])

  executionAvailableMiB = 7168
  const result = await run(6144, {}, async job => {
    assert.deepEqual(job.inputs, {})
    assert.deepEqual(broker.getBrokerSnapshot().leases.map(lease => lease.ramMiB), [6144])
    return 'admitted'
  })
  assert.equal(result, 'admitted')
  assert.deepEqual(broker.getBrokerSnapshot().leases, [])
})
