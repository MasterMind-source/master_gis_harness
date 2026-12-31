/** Hardware advisor receipts retain their independently recomputable broker measurements. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { hardwareFacts } from '@deepseek-ai/dsh-gis-sandbox-runner/hardware'
import { auditedProducer } from '../src/capabilities.ts'
import { matchesReceiptV2, renderVerifiedFacts } from '../src/facts.ts'

function receipt(broker) {
  const tool = 'gis_hardware_advise'
  const { id: plugin, version: pluginVersion } = auditedProducer(tool)
  const profile = {
    cpu: { logicalCores: 4 }, ram: { availableMiB: 8192 },
    sandbox: { bwrap: true, oci: false, gpuPassthrough: false },
    backends: Object.fromEntries(['cpu', 'cuda', 'rocm', 'mps'].map(name =>
      [name, { detected: name === 'cpu', runnableInSandbox: name === 'cpu' }])),
    ...broker && { broker },
  }
  const verifiedFacts = hardwareFacts(profile, createHash('sha256').update(JSON.stringify(profile)).digest('hex'))
  return { tool, plugin, pluginVersion, callId: 'sample', sessionId: null, success: true, profile, advice: {},
    receiptVersion: 'gis.receipt.v2', verifiedFacts, deliveryCard: renderVerifiedFacts(verifiedFacts) }
}

test('broker facts survive v2 verification and reject inconsistent or private fields even with a matching hash', () => {
  const broker = { active: 3, quarantined: 3, lockedRamMiB: 6144, availableRamMiB: 0, status: 'quarantine_blocked' }
  const value = receipt(broker)
  assert.ok(matchesReceiptV2(value))
  assert.match(value.deliveryCard, /broker.quarantined=3 leases/)
  assert.match(value.deliveryCard, /broker.availableRamMiB=0 MiB/)
  assert.equal(matchesReceiptV2(receipt({ ...broker, status: 'ready' })), false)
  assert.equal(matchesReceiptV2(receipt({ ...broker, leases: [] })), false)
  assert.equal(matchesReceiptV2(receipt({ ...broker, active: 2 })), false)
  assert.ok(matchesReceiptV2(receipt({ status: 'uninitialized', active: 0, quarantined: 0,
    availableRamMiB: null, lockedRamMiB: 0 })))
  assert.ok(matchesReceiptV2(receipt({ status: 'read_error', active: null, quarantined: null,
    availableRamMiB: null, lockedRamMiB: null })))
  assert.ok(matchesReceiptV2(receipt()))
})
