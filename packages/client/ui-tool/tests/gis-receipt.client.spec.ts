import { describe, expect, it } from 'vitest'
import { capabilityReadback, gisExecutionReadback, gisReceiptSummary } from '../src/client/tool/models/gis-receipt.ts'

describe('recorded GIS capability guidance', () => {
  it.each([
    ['unobserved', 'refresh_discovery', 'cap.unknown', 'cap.refresh'],
    ['not_probed', 'run_doctor', 'cap.notProbed', 'cap.doctor'],
    ['pack_inactive', 'switch_pack_and_restart', 'cap.packInactive', 'cap.launcher'],
    ['preset_required', 'select_preset_before_first_turn', 'cap.presetRequired', 'cap.presets'],
    ['deferred', 'activate_next_step', 'cap.activation', 'cap.tools'],
    ['policy_forbidden', 'respect_policy', 'cap.forbidden', 'cap.policy'],
    ['policy_denied', 'respect_policy', 'cap.forbidden', 'cap.policy'],
    ['dev_authorization_required', 'request_separate_dev_authorization', 'cap.authorization', 'cap.dev'],
    ['dev_auth_required', 'request_separate_dev_authorization', 'cap.authorization', 'cap.dev'],
    ['runtime_unavailable', 'check_runtime', 'cap.unavailable', 'cap.runtime'],
    ['unavailable', 'check_runtime', 'cap.unavailable', 'cap.runtime'],
    ['missing', 'request_creation_mode', 'cap.missing', 'cap.creation'],
  ])('interprets %s and its recorded next action', (reasonCode, nextAction, label, action) => {
    const capability = 'example.tool'
    const status = reasonCode === 'missing' ? 'missing' : label === 'cap.unavailable' ? 'unavailable' : 'unknown'
    const receipt = {
      capabilityGaps: [{ capability, status }],
      capabilityGuidance: [{ capability, reasonCode, nextAction, recommendedPacks: [] }],
    }
    expect(capabilityReadback(receipt).gaps).toMatchObject([{ capability, label, nextAction: action }])
  })

  it('retains a legacy unavailable gap with the runtime blocker and no inferred action', () => {
    const receipt = {
      capabilityGaps: [{ capability: 'geoai_gpu', status: 'unavailable',
        runtime: { tier: 'geoai_gpu', reasonCode: 'CUDA_MISSING', remediation: 'Verify CUDA passthrough.' } }],
    }
    expect(capabilityReadback(receipt).gaps).toEqual([{
      capability: 'geoai_gpu', label: 'cap.unavailable', blocker: 'Verify CUDA passthrough.',
      nextAction: undefined, recommendedPacks: [], recommendedPresets: [],
    }])
  })

  it('keeps original gap positions and binds recommendations only to the matching capability', () => {
    const receipt = {
      capabilityGaps: [
        null, { capability: 'terrain.derive', status: 'unknown' }, { capability: 'map.produce', status: 'unknown' },
      ],
      capabilityGuidance: [
        { capability: 'terrain.derive', reasonCode: 'preset_required', recommendedPresets: ['wrong-preset'] },
        { capability: 'raster.ignored', reasonCode: 'pack_inactive', recommendedPacks: ['gis-pack-ignored'] },
        { capability: 'map.produce', reasonCode: 'preset_required', nextAction: 'select_preset_before_first_turn',
          recommendedPacks: ['../escape', 'gis-pack-cartography', 'gis-pack-cartography', null],
          recommendedPresets: ['remote-sensing', '', 'remote-sensing', false] },
      ],
    }
    expect(capabilityReadback(receipt).gaps).toMatchObject([
      { capability: 'terrain.derive', label: 'cap.unknown', nextAction: undefined, recommendedPacks: [], recommendedPresets: [] },
      { capability: 'map.produce', label: 'cap.presetRequired', nextAction: 'cap.presets',
        recommendedPacks: ['gis-pack-cartography'], recommendedPresets: ['remote-sensing'] },
    ])
  })

  it('keeps unconfirmed availability when a mismatched recommendation suggests authoring', () => {
    const receipt = {
      capabilityGaps: [{ capability: 'example', status: 'unknown' }],
      capabilityGuidance: [{ capability: 'example', reasonCode: 'missing', nextAction: 'request_creation_mode' }],
    }
    expect(capabilityReadback(receipt).gaps).toMatchObject([{ label: 'cap.unknown', nextAction: undefined }])
  })
})

describe('recorded GIS execution evidence', () => {
  it('reads zero elapsed time from verified sandbox readback', () => {
    expect(gisExecutionReadback({ sandbox: { readback_verified: true, durationMs: 0 } }).elapsedMs).toBe(0)
  })

  it.each([
    { startedAt: 1000, finishedAt: 2000 },
    { elapsedMs: -1 },
    { durationMs: '100' },
    { verified: false, elapsedMs: 21 },
    { dirty: true, verifiedFacts: { facts: { durationMs: 10 } } },
    { sandbox: { readback_verified: false, durationMs: 50 } },
    { verifiedFacts: [{ name: 'durationMs', value: 10, unit: 's' }] },
    { verifiedFacts: [{ name: 'durationMs', value: 10 }, { name: 'durationMs', value: 20 }] },
  ])('omits unsupported timing from %j', (readback) => {
    expect(gisExecutionReadback({ readback }).elapsedMs).toBeUndefined()
  })

  it('uses the recorded batch counts, including zeros, and drops invalid counts', () => {
    const execution = gisExecutionReadback({
      readback: { fanOutProgress: { total: 4, completed: 5, failed: 0, skipped: -1, reused: 1.5, pending: '2' } },
    })
    expect(execution.fanOut).toEqual([{ nodeId: undefined, facts: [
      { label: 'fanOut.total', value: 4 },
      { label: 'fanOut.failed', value: 0 },
    ] }])
    expect(gisExecutionReadback({ readback: { nodes: [{ nodeId: 'tiles', state: 'running' }] } }).fanOut).toEqual([])
  })

  it('keeps an approval blocker and uses the business failure reported by the workflow receipt', () => {
    const receipt = { ok: false, readback: { diagnostic: { code: 'APPROVAL_DIGEST_MISMATCH' } } }
    expect(gisExecutionReadback(receipt).blocker).toBe('APPROVAL_DIGEST_MISMATCH')
    expect(gisReceiptSummary(receipt).status).toBe('status.error')
  })
})
