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

test('paired discovery advice explains activation, presets, packs and authorization', () => {
  const cases = [
    [{ status: 'available', mode: 'active', target: core }, 'active', 'use', 'use', /this step/u],
    [{ status: 'available', mode: 'activation', target: library }, 'deferred', 'activate_next_step', 'activate', /next step/u],
    [{ status: 'forbidden', reason: 'policy' }, 'preset_required', 'select_preset_before_first_turn',
      'refuse-creation-mode', /gis-3d-survey before the first turn/u, { recommendedPresets: ['gis-3d-survey'] }],
    [{ status: 'forbidden', reason: 'policy' }, 'pack_inactive', 'switch_pack_and_restart',
      'refuse-creation-mode', /gis-pack-qgis or gis-pack-workbench-all in Launcher and restart/u,
      { recommendedPacks: ['gis-pack-qgis', 'gis-pack-workbench-all'] }],
    [{ status: 'forbidden', reason: 'policy' }, 'policy_forbidden', 'respect_policy',
      'refuse-creation-mode', /Current policy blocks/u],
    [{ status: 'forbidden', reason: 'separate-authorization' }, 'dev_authorization_required', 'request_separate_dev_authorization',
      'refuse-creation-mode', /separate authorization.*single-use approval.*approvedTrainer.*BLOCKED_NO_HW_VRAM_ISOLATION/u, { recommendedPacks: ['gis-pack-geoai-dev'] }],
  ]
  for (const [gap, reasonCode, nextAction, action, wording, selections] of cases) {
    const capability = 'mapping-task'
    const attribution = { capability, reasonCode, nextAction, recommendedPacks: [], ...selections }
    const { guidance, ...legacy } = planCapabilityGap({ capability, ...gap }, attribution)
    assert.deepEqual(legacy, planCapabilityGap({ capability, ...gap }))
    assert.equal(legacy.action, action)
    assert.match(guidance.message, wording)
    const { capability: _capability, ...expected } = attribution
    assert.deepEqual(guidance, { ...expected, message: guidance.message })
  }
})

test('paired discovery advice distinguishes broken, unobserved and unprobed runtimes', () => {
  const capability = 'geoai_gpu'
  const cases = [
    ['unavailable', 'backend-unready', 'runtime_unavailable', 'check_runtime', /UNAVAILABLE.*approvedTrainer/u, 'Use the trusted Host approvedTrainer.'],
    ['unknown', 'index-incomplete', 'unobserved', 'refresh_discovery', /observations are incomplete.*Refresh discovery/u],
    ['unknown', 'runtime-tier', 'not_probed', 'run_doctor', /Run Doctor.*Select OCI and rerun Doctor/u, 'Select OCI and rerun Doctor.'],
    ['unknown', 'runtime-tier', 'selected', 'check_exact_tool', /Check the exact tool/u],
    ['unknown', 'ambiguous', 'ambiguous', 'check_exact_tool', /Several capabilities match/u],
  ]
  for (const [status, reason, reasonCode, nextAction, wording, remediation] of cases) {
    const plan = planCapabilityGap({ capability, status, reason, runtime: { remediation } },
      { capability, reasonCode, nextAction, recommendedPacks: [] })
    assert.equal(plan.action, 'refuse-creation-mode')
    assert.equal(plan.status, status)
    assert.equal(plan.reason, reason)
    assert.equal(plan.guidance.reasonCode, reasonCode)
    assert.equal(plan.guidance.nextAction, nextAction)
    assert.match(plan.guidance.message, wording)
  }
})

test('paired creation advice requires matching confirmed absence', () => {
  const capability = 'gis-new-analysis'
  const missing = { capability, status: 'missing' }
  const attribution = { capability, reasonCode: 'missing', nextAction: 'request_creation_mode', recommendedPacks: [] }
  const plan = planCapabilityGap(missing, attribution)
  assert.equal(plan.action, 'request-creation-mode')
  assert.match(plan.guidance.message, /confirmed this capability is missing.*separate authorization/u)
  for (const [gap, row] of [
    [{ capability, status: 'unknown', reason: 'index-incomplete' }, attribution],
    [missing, { ...attribution, capability: 'other-capability' }],
    [missing, { ...attribution, reasonCode: 'unobserved', nextAction: 'refresh_discovery' }],
    [missing, { ...attribution, nextAction: 'refresh_discovery' }],
  ]) {
    assert.deepEqual(planCapabilityGap(gap, row),
      { capability, tier: null, action: 'refuse-creation-mode', status: 'unknown', reason: 'discovery-guidance-mismatch' })
  }
})
