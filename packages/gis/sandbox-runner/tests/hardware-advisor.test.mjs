import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Tools, { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import './isolated-broker.mjs'
import { ResourceBroker } from '../src/resource-broker.ts'
import { readHardwareLeases } from '../hardware/index.mjs'
import * as plugin from '../src/hardware-advisor.ts'

test('advisor registers a structured v2 receipt, validates workload arguments and disposes', async t => {
  const unavailable = { detected: false, runnableInSandbox: false, isolationTier: 'unavailable',
    reason: 'Driver unavailable', devices: [], runnableDevices: [] }
  const profile = {
    cpu: { logicalCores: 8, availableCores: 6, arch: 'arm64', platform: 'darwin' },
    ram: { totalMiB: 8192, availableMiB: 1500 },
    sandbox: { mode: 'L1_OCI', bwrap: false, oci: true, gpuPassthrough: false },
    backends: { cuda: unavailable, rocm: unavailable, mps: { ...unavailable, detected: true },
      cpu: { detected: true, runnableInSandbox: true, isolationTier: 'cpu_only', devices: [], runnableDevices: [] } },
  }
  const ledger = new ResourceBroker(process.env.GIS_RESOURCE_BROKER_DB, () => profile)
  t.after(() => ledger.close())
  const grant = ledger.reserve(ledger.estimate('standard', { ramMiB: 1000 }))
  assert.ok(grant.ok)
  let calls = 0
  const uuid = 'GPU-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  let gpuLeases
  const occupancy = () => ({ ...readHardwareLeases(() => profile), ...gpuLeases && { gpuLeases } })
  const probes = {
    readHardwareLeases: occupancy,
    probeHardwareProfileAsync: async () => { calls++; return { ...profile, ...occupancy() } },
  }
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('systemPrompt', { tools() {} })
  await ctx.plugin(Tools)
  const tools = ctx.get('tools')
  const fiber = ctx.plugin({ ...plugin, apply(ctx, config) { plugin.apply(ctx, config, probes) } })
  await fiber
  const [tool] = tools.definitions()
  assert.equal(tool.name, 'gis_hardware_advise')
  const exec = { signal: new AbortController().signal, callId: 'hardware-test' }
  const value = await tool.execute({ workload: 'reviewed-gpu' }, exec)
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, value, ''), [])
  assert.equal(value.receiptVersion, 'gis.receipt.v2')
  assert.equal(value.advice.recommendedBackend, 'cpu')
  assert.match(value.advice.fallbackReason, /No verified sandbox GPU/)
  assert.equal(value.profile.backends.mps.detected, true)
  assert.deepEqual(value.profile.broker, { status: 'ready', active: 1, quarantined: 0, lockedRamMiB: 1000, availableRamMiB: 500 })
  assert.ok(value.deliveryCard.includes('broker.availableRamMiB=500 MiB'))
  const hash = createHash('sha256').update(JSON.stringify(value.profile)).digest('hex')
  for (const fact of value.verifiedFacts) {
    const valueAtSource = fact.sourceField.split('.').reduce((row, key) => row[key], value)
    assert.equal(fact.value, valueAtSource)
    assert.equal(fact.readbackHash, hash)
  }
  assert.ok(value.deliveryCard.includes('backends.mps.runnableInSandbox=false'))
  assert.deepEqual(JSON.parse(tool.output.render({}, value)[0].text), value)
  assert.equal((await ctx.get('gisHardwareAdvisor').guidance(exec.signal)).backends.mps.runnableInSandbox, false)
  ledger.quarantine(grant.leaseId, grant.leaseGeneration, 'CLEANUP_FAILED', { path: process.env.GIS_RESOURCE_BROKER_DB })
  assert.ok(ledger.reserve(ledger.estimate('standard', { ramMiB: 500 })).ok)
  const refreshed = await ctx.get('gisHardwareAdvisor').guidance(exec.signal)
  assert.deepEqual(refreshed.broker, {
    status: 'quarantine_blocked', active: 2, quarantined: 1, lockedRamMiB: 1500, availableRamMiB: 0,
  })
  assert.equal(calls, 1)
  gpuLeases = { busyGpuUuids: [], quarantinedGpuUuids: [uuid], exclusiveReadyGpuUuids: [] }
  const guidance = await ctx.get('gisHardwareAdvisor').guidance(exec.signal)
  assert.deepEqual(guidance.reviewedWorkload.gpuLeases, gpuLeases)
  assert.equal(calls, 2)
  const blocked = await tool.execute({ workload: 'reviewed-gpu' }, exec)
  assert.deepEqual(blocked.advice.gpuLeases, gpuLeases)
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, blocked, ''), [])
  await assert.rejects(tool.execute({ minVramMiB: -1 }, exec))
  await fiber.dispose()
  assert.deepEqual(tools.definitions(), [])
  assert.equal(ctx.get('gisHardwareAdvisor'), undefined)
})
