import assert from 'node:assert/strict'
import { test } from 'node:test'
import profile from '../lib/backend-profile.json' with { type: 'json' }

test('graph admission and result budgets remain independent', () => {
  const { limits } = profile
  assert.equal(limits.nodes, 24_000)
  assert.equal(limits.arcs, 64_000)
  assert.equal(limits.graphBytes, 64 * 2 ** 20)
  assert.equal(limits.outputBytes, 2 * 2 ** 20)
  assert.equal(limits.routeArcs, 4096)
})
