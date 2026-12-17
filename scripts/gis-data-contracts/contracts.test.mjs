import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateHandoff } from './contracts.mjs'

const x = 'f'.repeat(64)
const cases = [
  ['D06', { horizontalCrs: 'EPSG:26917', verticalDatum: 'NAVD88', horizontalUnit: 'm', verticalUnit: 'm',
    pointCount: 2, bounds: [0, 0, 1, 2, 2, 3], classes: [2] }, [
    ['horizontalCrs', null, 'REFERENCE'], ['horizontalCrs', 'EPSG:4326', 'REFERENCE'], ['verticalDatum', '', 'REFERENCE'], ['verticalUnit', 'ft', 'UNIT'],
    ['classes', [256], 'CLASSIFICATION'], ['bounds', [0, 0, 4, 2, 2, 3], 'BOUNDS'],
  ]],
  ['D04', { crs: 'EPSG:26917', coordinateUnit: 'm', graphModel: 'DIRECTED_MULTIGRAPH_ARCS', snapToleranceM: 0,
    metric: 'time', unit: 's', nodes: ['a', 'b'], arcs: [{ from: 'a', to: 'b', cost: 1 }], origin: 'a', destination: 'b' }, [
    ['arcs', [{ from: 'b', to: 'a', cost: 1 }], 'UNREACHABLE'], ['unit', 'm', 'IMPEDANCE'], ['crs', 'EPSG:4326', 'REFERENCE'],
    ['snapToleranceM', 1, 'PRENODED'], ['destination', 'other', 'SNAP'],
  ]],
  ['D02', { frame: 'GEOREFERENCED', crs: 'EPSG:26917', scaleMPerUnit: 1, pixelUnit: 'px', fx: 10, fy: 11,
    principalPoint: [5, 6], distortionModel: 'SIMPLE_RADIAL', distortion: [0], gcpCount: 3, accuracy: 'UNVERIFIED' }, [
    ['distortion', [], 'DISTORTION'], ['fx', 0, 'INTRINSICS'], ['frame', '', 'REFERENCE'],
    ['gcpCount', 2, 'GEOREFERENCE'], ['scaleMPerUnit', null, 'GEOREFERENCE'], ['accuracy', 'VERIFIED', 'ACCURACY'],
  ]],
  ['D01', { timeSystem: 'UTC', leapSecondTableDate: '2026-01-01', gpstMinusUtcS: 18, frame: 'ITRF2020',
    positionM: [100, 200, 300], quality: 'FLOAT', ephemerisSha256: x, baseStation: 'base' }, [
    ['timeSystem', 'LOCAL', 'TIME_SYSTEM'], ['gpstMinusUtcS', null, 'LEAP_SECOND'],
    ['gpstMinusUtcS', -1000000, 'LEAP_SECOND'], ['leapSecondTableDate', '2026-02-31', 'LEAP_SECOND'], ['frame', 'ITRF', 'FRAME'],
    ['ephemerisSha256', '', 'EPHEMERIS'], ['baseStation', null, 'BASE_STATION'], ['quality', 'VALID', 'QUALITY'],
  ]],
  ['D03', { unit: 'm', verticalDatum: 'NAVD88', observations: 3, unknowns: 2, dof: 1, rank: 2,
    inverseVarianceWeights: [1, 1, 1], chiSquare: 0.5, closureM: -0.002 }, [
    ['dof', 0, 'REDUNDANCY'], ['rank', 1, 'RANK'], ['inverseVarianceWeights', [1, -1, 1], 'WEIGHT'],
    ['chiSquare', -1, 'DIAGNOSTICS'], ['closureM', null, 'DIAGNOSTICS'],
  ]],
  ['D07', { crs: 'EPSG:26917', projected: true, distanceUnit: 'm', sampleCount: 3, parameterCount: 2,
    designRank: 2, weights: 'ROW_STANDARDIZED', matrix: [[0, 1, 0], [0.5, 0, 0.5], [0, 1, 0]],
    claim: 'NON_CAUSAL', uncertainty: 'sampling uncertainty reported' }, [
    ['projected', false, 'PROJECTED_METRIC'], ['crs', 'EPSG:4326', 'PROJECTED_METRIC'], ['parameterCount', 3, 'SAMPLE_INSUFFICIENT'], ['designRank', 1, 'COLLINEARITY'],
    ['weights', 'SYMMETRIC', 'WEIGHTS_INVARIANT'], ['matrix', [[0, 1, 0], [1, 0, 0], [0, 0.5, 0]], 'WEIGHTS_INVARIANT'],
    ['claim', 'CAUSAL', 'UNCERTAINTY'], ['uncertainty', '', 'UNCERTAINTY'],
  ]],
]

for (const [contract, accepted, invalid] of cases) {
  const data = { schemaVersion: 1, contract, ...accepted }
  test(contract + ' accepts a complete handoff', () => validateHandoff(data))
  test(contract + ' rejects an undeclared field', () => {
    assert.throws(() => validateHandoff({ ...data, unofficial: true }), /HANDOFF_FIELDS_INVALID/u)
  })
  for (const [field, value, message] of invalid) {
    test(contract + ' rejects invalid ' + field, () => {
      assert.throws(() => validateHandoff({ ...data, [field]: value }), new RegExp(message, 'u'))
    })
  }
}

test('D03 accepts a positive definite covariance and rejects singular covariance', () => {
  const { inverseVarianceWeights: _weights, ...accepted } = cases.find(([id]) => id === 'D03')[1]
  const data = { schemaVersion: 1, contract: 'D03', ...accepted }
  validateHandoff({ ...data, covarianceM2: [[2, 1, 0], [1, 2, 0], [0, 0, 1]] })
  assert.throws(() => validateHandoff({ ...data, covarianceM2: [[1, 1, 0], [1, 1, 0], [0, 0, 1]] }), /SURVEY_WEIGHT_INVALID/u)
})
