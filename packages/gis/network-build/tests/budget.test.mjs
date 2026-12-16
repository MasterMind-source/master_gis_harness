import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Config } from '../lib/index.js'

test('directed arcs and topology work have independent deployment budgets', () => {
  const config = Config({ workspaceRoot: '/workspace', backendRoot: '/deps', datasets: [] })
  assert.equal(config.maxNodes, 24_000)
  assert.equal(config.maxArcs, 64_000)
  assert.equal(config.maxFeatures, 64_000)
  assert.equal(config.maxIntersectionChecks, 500_000)
  assert.equal(config.maxOutputBytes, 64 * 2 ** 20)
  assert.equal(Config({ ...config, maxArcs: 15 }).maxArcs, 15)
})
