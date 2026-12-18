import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyAreas, type AreaRecord } from '../src/classification.ts'

function inputs(values: number[]): AreaRecord[] {
  return values.map((value, index) => ({
    geoid: String(index + 1).padStart(2, '0'), usps: 'ZZ', name: 'Fixture', ALAND: value, AWATER: 0,
  }))
}

void test('exact boundaries, ties, zero and maximum assignment conserve counts and sums', () => {
  const { assignments, classes, areaSumM2 } = classifyAreas(inputs([0, 1000000, 2000000, 2000000, 4000000]), 'ALAND', 2)
  assert.deepEqual(assignments.map(row => row.classIndex), [1, 1, 2, 2, 2])
  assert.deepEqual(classes.map(row => [row.labelKm2, row.count, row.areaSumM2]),
    [['[0.000, 2.000)', 2, 1000000], ['[2.000, 4.000]', 3, 8000000]])
  assert.equal(areaSumM2, 9000000)
})

void test('fractional thresholds stay exact and empty classes are retained', () => {
  const { assignments, classes } = classifyAreas(inputs([1, 2]), 'ALAND', 3)
  assert.deepEqual(assignments.map(row => row.classIndex), [1, 3])
  assert.deepEqual(classes.map(row => row.count), [1, 0, 1])
  assert.deepEqual(classes[0]?.upper, { numeratorM2: '4', denominator: 3 })
  assert.deepEqual(classes[1]?.upper, { numeratorM2: '5', denominator: 3 })
  assert.equal(classes[2]?.upperInclusive, true)
})

void test('a constant field yields a single closed interval', () => {
  const { assignments, classes, areaSumM2 } = classifyAreas(inputs([4, 7, 9]), 'AWATER', 5)
  assert.deepEqual(assignments.map(row => row.classIndex), [1, 1, 1])
  assert.deepEqual(classes, [{
    index: 1, lower: { numeratorM2: '0', denominator: 1 }, upper: { numeratorM2: '0', denominator: 1 },
    upperInclusive: true, count: 3, areaSumM2: 0, labelKm2: '[0.000, 0.000]',
  }])
  assert.equal(areaSumM2, 0)
})
