import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import { outputSchema, checkAdjustment, workflowContract } from '../src/index.ts'
import { governance, publicationEvidence } from '../src/v8.ts'

const rows = [0.999, 1.001].map((observedM, i) => ({
  index: i + 1, from: 'A', to: 'B', observedM, priorStddevM: 0.001, sourceDistanceKm: null,
  weightModel: 'EXPLICIT_STDDEV', adjustedM: 1, residualM: 1 - observedM,
  adjustedStddevM: Math.sqrt(5e-7), absoluteStandardizedResidual: null,
}))
const squares = rows.reduce((sum, row) => sum + (row.residualM / row.priorStddevM) ** 2, 0)
const ratio = Math.sqrt(squares)
const detail = {
  statistics: {
    pointCount: 2, fixedPointId: 'A', fixedHeightM: 100, observationCount: 2, unknownCount: 1, degreesOfFreedom: 1,
    datumDefect: 0, weightedSumSquares: squares, aprioriVarianceFactor: 1, aposterioriVarianceFactor: squares,
    sigma0PriorMm: 1, sigma0PosteriorMm: ratio, maxAbsResidualM: Math.max(...rows.map(row => Math.abs(row.residualM))),
    globalTest: { confidence: 0.95, status: 'PASS', sigmaRatio: ratio, lower: 0.02, upper: 2.25 },
  },
  points: [
    { id: 'A', heightM: 100, fixed: true, priorStddevM: null },
    { id: 'B', heightM: 101, fixed: false, priorStddevM: Math.sqrt(5e-7) },
  ],
  observations: rows,
  heightCovariance: { pointIds: ['B'], upperRowsM2: [[5e-7]], scale: 'APRIORI' },
}

test('adjustment readback verifies heights, covariance rows and residual statistics', () => {
  assert.deepEqual(checkAdjustment(detail), detail)
  for (const change of [
    { observations: [{ ...rows[0], residualM: 0 }, rows[1]] },
    { observations: [rows[0], { ...rows[1], priorStddevM: 1 }] },
    { points: [detail.points[0], { ...detail.points[1], heightM: 102 }] },
    { heightCovariance: { ...detail.heightCovariance, pointIds: ['A'] } },
    { statistics: { ...detail.statistics, weightedSumSquares: 0 } },
    { statistics: { ...detail.statistics, globalTest: { ...detail.statistics.globalTest, status: 'FAIL' } } },
  ]) assert.equal(checkAdjustment({ ...detail, ...change }), undefined)
})

test('adjustment receipt binds the checked table and datum', () => {
  const primary = Buffer.from(JSON.stringify({ ...detail, reference: { verticalDatum: 'local' } }))
  assert.doesNotThrow(() => valueSchemaSpecToJsonSchema(outputSchema))
  const evidence = publicationEvidence('runs/fixture/adjustment.json', primary,
    [['points', detail.points.length, 'points', 'Checked points', 'statistics.pointCount']])
  assert.equal(evidence.output.sha256, createHash('sha256').update(primary).digest('hex'))
  assert.equal(evidence.verifiedFacts[0].readbackHash, evidence.output.sha256)
  assert.equal(workflowContract.inputs[0].unitPolicy, 'meter')
  assert.deepEqual(governance, { workload: 'standard', cpuThreads: 1 })
})

test('the three-point leveling adjustment accepts Gama’s rounded ratio and rejects inconsistent evidence', () => {
  const leveled = JSON.parse(readFileSync(new URL('./fixtures/three-point-leveling.json', import.meta.url)))
  const { statistics } = leveled
  assert.equal(statistics.globalTest.sigmaRatio, 0.577)
  assert.equal(statistics.sigma0PosteriorMm / statistics.sigma0PriorMm, 0.57735027)
  assert.deepEqual(checkAdjustment(leveled), leveled)
  for (const change of [{ sigmaRatio: 0.578 }, { status: 'FAIL' }, { upper: 0.576 }]) {
    assert.equal(checkAdjustment({ ...leveled, statistics: {
      ...statistics, globalTest: { ...statistics.globalTest, ...change },
    } }), undefined)
  }
  const corruptedResidual = structuredClone(leveled)
  corruptedResidual.observations[0].residualM = 0
  assert.equal(checkAdjustment(corruptedResidual), undefined)
})
