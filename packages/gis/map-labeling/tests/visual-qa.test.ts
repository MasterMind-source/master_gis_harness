/** Standalone label preview receipts retain their zero-collision publication rule. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cartographyFacts } from '../../plugin-catalog/src/cartography-facts.ts'

void test('projects the native labeling readback only for a collision-free published preview', () => {
  const tool = 'map.labeling.render'
  const sha256 = 'a'.repeat(64)
  const preview = {
    success: true, sessionId: 'session', callId: 'call',
    output: { path: 'runs/labels/labels.png', sha256, sizeBytes: 400, mediaType: 'image/png' },
    qc: { status: 'PASSED', readbackPassed: true }, execution: { state: 'completed', exitCode: 0 },
    width: 80, height: 60, placedCount: 3, unplacedCount: 1, overlapCount: 0,
  }
  const result = cartographyFacts(preview, tool)
  assert.equal(result?.verifiedFacts.find(fact => fact.name === 'placedCount')?.value, 3)
  assert.equal(result?.verifiedFacts.find(fact => fact.name === 'overlapCount')?.readbackHash, sha256)
  assert.equal(cartographyFacts({ ...preview, overlapCount: 1 }, tool), undefined)
})
