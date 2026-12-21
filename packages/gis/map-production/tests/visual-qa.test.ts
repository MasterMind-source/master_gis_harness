/** Validate the visual QA publication receipt and its independent cartography facts. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema, type InferValue } from '@deepseek-ai/dsh-tools'
import { cartographyFacts } from '../../plugin-catalog/src/cartography-facts.ts'
import { matchesVisualQa, visualQaFacts, visualQaOptions, visualQaRoundLimit, visualQaSchema } from '../src/visual-qa.ts'

type Qa = InferValue<typeof visualQaSchema>
const firstHash = 'a'.repeat(64)
const secondHash = 'b'.repeat(64)
const thirdHash = 'c'.repeat(64)
const manifestHash = 'd'.repeat(64)
const first = { file: 'layout.png', sha256: firstHash, bytes: 10 }
const second = { ...first, sha256: secondHash }
const third = { ...first, sha256: thirdHash }
const round = (number: 1 | 2 | 3, pngSha256: string, edgeClipRatio: number): Qa['rounds'][number] => ({
  round: number, pngSha256,
  metrics: { blankRatio: 0.5, edgeClipRatio, clippedEdges: edgeClipRatio ? ['left'] : [], contrastRatio: 8, labelOverlapRate: 0 },
  adjustments: number === 1 ? {} : { canvasPaddingMm: number === 2 ? 1 : 2 },
})
const passing: Qa = {
  maxRounds: 3, rounds: [round(1, firstHash, 0.25), round(2, secondHash, 0)],
  selectedRound: 2, selectedArtifact: second, stopReason: 'passed',
}

function receipt(qa?: Qa) {
  return {
    tool: 'map.produce_cartography', success: true, sessionId: 'session', callId: 'call',
    output: { path: 'runs/map/production.json', sha256: manifestHash, sizeBytes: 1000, mediaType: 'application/json' },
    qc: { status: 'PASSED', readbackPassed: true }, execution: { state: 'completed', exitCode: 0 },
    manifest: {
      assetSnapshotDigest: manifestHash, layerCount: 1, selectedFeatureCount: 0, frameCount: 1,
      placedLabelCount: 0, labeledLayerCount: 0, styledLayerCount: 0, pages: [],
      files: [qa?.selectedArtifact ?? first], ...(qa && { visualQa: qa }),
    },
  }
}

void test('admits only the bounded visual QA request options', () => {
  const check = valueSchemaSpecToJsonSchema(visualQaOptions)
  assert.equal(visualQaRoundLimit(undefined), 3)
  assert.equal(visualQaRoundLimit({ maxRounds: 1 }), 1)
  assert.equal(visualQaRoundLimit({ maxRounds: 3 }), 3)
  for (const value of [{ maxRounds: 4 }, { maxRounds: 1.5 }, { canvasPaddingMm: 2 }, { adjustment: { stroke: '#000000' } }]) {
    assert.equal(visualQaRoundLimit(value), undefined)
    assert.ok(validateJsonSchemaValue(check, value).length)
  }
})

void test('validates the selected round and PNG hash after improved diagnostics pass', () => {
  const { required: _required, ...schema } = visualQaSchema
  assert.deepEqual(validateJsonSchemaValue(valueSchemaSpecToJsonSchema(schema), passing), [])
  assert.equal(matchesVisualQa(passing, second, 3, true), true)
  assert.equal(matchesVisualQa(passing, first, 3, true), false)
  assert.equal(matchesVisualQa(passing, second, 3, false), false)
  assert.equal(matchesVisualQa(passing, second, 1, true), false)
})

void test('binds the earlier artifact when the next round fails to improve', () => {
  const stalled: Qa = { ...passing, rounds: [round(1, firstHash, 0.25), round(2, secondHash, 0.25)],
    selectedRound: 1, selectedArtifact: first, stopReason: 'no_improvement' }
  assert.equal(matchesVisualQa(stalled, first, 3, true), true)
  assert.equal(matchesVisualQa({ ...stalled, selectedRound: 2, selectedArtifact: second }, second, 3, true), false)
  assert.equal(matchesVisualQa({ ...stalled, rounds: [...stalled.rounds, round(3, thirdHash, 0)] }, third, 3, true), false)
  const capped: Qa = { ...stalled, rounds: [round(1, firstHash, 0.25), round(2, secondHash, 0.2), round(3, thirdHash, 0.1)],
    selectedRound: 3, selectedArtifact: third, stopReason: 'max_rounds_reached' }
  assert.equal(matchesVisualQa(capped, third, 3, true), true)
  assert.equal(matchesVisualQa({ ...capped, rounds: [...capped.rounds, round(3, thirdHash, 0)] }, third, 3, true), false)
})

void test('projects every round and binds the projection to the published manifest', () => {
  const raw = receipt(passing)
  const facts = cartographyFacts(raw, raw.tool)?.verifiedFacts.filter(fact => fact.name.startsWith('visualQa.'))
  assert.deepEqual(facts?.map(({ name, value, unit, definition }) => [name, value, unit, definition]), visualQaFacts(passing))
  assert.ok(facts?.every(fact => fact.readbackHash === manifestHash))
  assert.ok(facts?.every(fact => ['number', 'boolean'].includes(typeof fact.value)))
  assert.equal(facts?.find(fact => fact.name === 'visualQa.round1.clippedEdgeCount')?.value, 1)
  assert.equal(facts?.find(fact => fact.name === 'visualQa.round2.clippedEdgeCount')?.value, 0)
  assert.equal(facts?.find(fact => fact.name === 'visualQa.passed')?.value, true)
  assert.equal(cartographyFacts({ ...raw, manifest: { ...raw.manifest, files: [first] } }, raw.tool), undefined)
  const invalid = receipt({ ...passing, rounds: [round(1, firstHash, 0.25),
    { ...round(2, secondHash, 0), adjustments: { canvasPaddingMm: 2 } }] })
  assert.equal(cartographyFacts(invalid, invalid.tool), undefined)
  assert.equal(cartographyFacts(receipt(), raw.tool)?.verifiedFacts.length, 6)
})
