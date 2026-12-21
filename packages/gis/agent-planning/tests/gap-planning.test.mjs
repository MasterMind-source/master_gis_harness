import assert from 'node:assert/strict'
import { test } from 'node:test'
import { planCapabilityGap } from '../src/index.ts'

const core = { canonicalId: 'gis-coordinate', source: 'core', packId: null,
  requiredTools: ['coordinate.transform'], requiredAssets: [], requiresSeparateAuthorization: false }
const library = { canonicalId: 'gis-geoai-vision-guide', source: 'lib', packId: 'gis-pack-geoai-dev',
  requiredTools: ['geoai.preview', 'geoai.run'], requiredAssets: ['scene-profile'], requiresSeparateAuthorization: true }

test('active Core and independently approved extension capabilities are directly actionable', () => {
  const extension = { ...core, canonicalId: 'user-survey', source: 'approved-extension',
    extension: { snapshotId: 'a'.repeat(64), manifestSha256: 'b'.repeat(64) } }
  for (const target of [core, extension, library]) {
    const capability = target.canonicalId
    assert.deepEqual(planCapabilityGap({ capability, status: 'available', mode: 'active', target }),
      { capability, tier: 'core', action: 'use', target })
  }
})

test('on-demand library advice preserves the canonical ID, pack, dependencies and authorization requirement', () => {
  for (const requiresSeparateAuthorization of [false, true]) {
    const target = { ...library, requiresSeparateAuthorization }
    const capability = 'vision-analysis'
    assert.deepEqual(planCapabilityGap({ capability, status: 'available', mode: 'activation', target }),
      { capability, tier: 'lib', action: 'activate', target })
  }
})

test('only confirmed absence can request the separately authorized authoring profile', () => {
  const capability = 'gis-custom-workflow-capability'
  assert.deepEqual(planCapabilityGap({ capability, status: 'missing' }), {
    capability, tier: 'creation', action: 'request-creation-mode', profile: 'gis-dev-authoring',
    requiresSeparateAuthorization: true,
  })
  for (const [status, reason] of [['forbidden', 'policy'], ['forbidden', 'separate-authorization'],
    ['unknown', 'index-incomplete'], ['unknown', 'backend-unready'], ['unknown', 'ambiguous']]) {
    assert.deepEqual(planCapabilityGap({ capability, status, reason }),
      { capability, tier: null, action: 'refuse-creation-mode', status, reason })
  }
})
