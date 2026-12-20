import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import GisBundleManifest from '../src/index.ts'

test('preflight decision digest stays stable across check times and changes with the observed decision', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const service = new GisBundleManifest(ctx)
  const signal = new AbortController().signal
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-01T00:00:00Z') })
  const document = {
    schema_id: 'gis-harness/bundle', schema_version: '1.0', id: 'decision', version: '1.0.0', name: 'Decision',
    includes_plugins: ['qc'], optional_plugins: [], includes_skills: [], includes_pipeline_templates: [],
    optional_mcp_connectors: [], version_constraints: [], activation: { mode: 'explicit', scope: 'profile' }, status: 'REVIEWED_METADATA',
  }
  const inventory = {
    schemaVersion: 1,
    sources: [{ type: 'plugin', coverage: 'complete', revision: 'a'.repeat(64), readAt: new Date().toISOString() }],
    members: [{ type: 'plugin', id: 'qc', state: 'available', requires: [] }],
  }
  const first = await service.validateBundle(document, inventory, signal)
  t.mock.timers.tick(1000)
  const second = await service.validateBundle(document, inventory, signal)
  assert.equal(first.status, 'ready')
  assert.notEqual(first.receipt.resultSha256, second.receipt.resultSha256)
  assert.equal(first.receipt.decisionSha256, second.receipt.decisionSha256)
  const changed = await service.validateBundle(document, { ...inventory, members: [] }, signal)
  assert.equal(changed.status, 'blocked')
  assert.notEqual(changed.receipt.decisionSha256, first.receipt.decisionSha256)
})
