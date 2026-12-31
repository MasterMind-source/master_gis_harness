import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyAreas, type AreaRecord } from '../src/classification.ts'
import { readNumericColumn } from '../src/geojson.ts'
import { classificationMethods, classifyNumericSeries } from '../src/thematic.ts'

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

void test('equal intervals retain empty classes and assign exact boundaries to the upper class', () => {
  const result = classifyNumericSeries([-4, -2, 0, 4], { method: 'equal', k: 4 })
  assert.deepEqual(result.breaks, [-4, -2, 0, 2, 4])
  assert.deepEqual(result.assignments, [1, 2, 3, 4])
  assert.deepEqual(result.classes.map(c => c.frequency), [0.25, 0.25, 0.25, 0.25])
  assert.deepEqual(classifyNumericSeries([0, 1, 2, 12], { method: 'equal', k: 4 }).classes.map(c => c.count), [3, 0, 0, 1])
})

void test('quantiles balance ordered ranks, preserve ties and allow a final singleton interval', () => {
  const result = classifyNumericSeries([8, 6, 2, 2, 2, 4], { method: 'quantile', k: 3 })
  assert.deepEqual(result.breaks, [2, 4, 6, 8])
  assert.deepEqual(result.assignments, [3, 3, 1, 1, 1, 2])
  assert.deepEqual(result.classes.map(c => c.count), [3, 1, 2])
  assert.deepEqual(classifyNumericSeries([1, 2], { method: 'quantile', k: 12 }).breaks, [1, 2, 2])
})

void test('manual breaks preserve empty classes, exact boundary assignments and missing observations', () => {
  const breaks = Object.freeze([-5, 0, 3, 6, 10])
  const options = { method: 'manual', k: 4, breaks, nodata: -999 } as const
  const result = classifyNumericSeries([null, undefined, NaN, Infinity, -999, -5, -1, 0, 6, 10], options)
  assert.deepEqual(result.breaks, breaks)
  assert.equal(result.actualClasses, 4)
  assert.equal(result.missingCount, 5)
  assert.deepEqual(result.assignments, [null, null, null, null, null, 1, 1, 2, 4, 4])
  assert.deepEqual(result.classes.map(c => [c.count, c.frequency, c.upperInclusive]),
    [[2, 0.4, false], [1, 0.2, false], [0, 0, false], [2, 0.4, true]])
  assert.deepEqual(classifyNumericSeries([], options).classes.map(c => [c.count, c.frequency]),
    [[0, 0], [0, 0], [0, 0], [0, 0]])
})

void test('manual breaks require one more finite ordered boundary than classes and cover all eligible values', () => {
  const options = { method: 'manual', k: 2 } as const
  assert.throws(() => classifyNumericSeries([1], options), /3 manual break boundaries/)
  for (const breaks of [[], [0, 2], [0, 1, 2, 3]]) {
    assert.throws(() => classifyNumericSeries([1], { ...options, breaks }), /3 manual break boundaries/)
  }
  for (const breaks of [[0, 0, 2], [0, 2, 1], [0, NaN, 2], [0, 1, Infinity]]) {
    assert.throws(() => classifyNumericSeries([1], { ...options, breaks }), /finite and strictly increasing/)
  }
  for (const value of [-1, 3]) {
    assert.throws(() => classifyNumericSeries([value], { ...options, breaks: [0, 1, 2] }), /cover all finite observations/)
  }
  assert.throws(() => classifyNumericSeries([], { ...options, k: 13, breaks: [] }), /class count from 1 to 12/)
  assert.throws(() => classifyNumericSeries([1], { method: 'equal', k: 2, breaks: [0, 1, 2] }), /Choose manual/)
})

void test('Fisher–Jenks minimizes weighted within-class variance across every possible cut', () => {
  const values = [-3, -3, -3, 0, 2, 2, 5, 6, 15, 15, 20]
  const unique = [...new Set(values)]
  const sse = (part: number[]) => {
    const mean = part.reduce((sum, x) => sum + x, 0) / part.length
    return part.reduce((sum, x) => sum + (x - mean) ** 2, 0)
  }
  const costs = unique.slice(1).flatMap((a, index) => unique.slice(index + 2).map(b =>
    sse(values.filter(x => x < a)) + sse(values.filter(x => x >= a && x < b)) + sse(values.filter(x => x >= b))))
  const result = classifyNumericSeries(values, { method: 'jenks', k: 3 })
  const reversed = classifyNumericSeries(values.toReversed(), { method: 'jenks', k: 3 })
  assert.deepEqual(result.breaks, reversed.breaks)
  const cost = result.classes.reduce((sum, bin) =>
    sum + sse(values.filter((_, index) => result.assignments[index] === bin.index)), 0)
  assert.ok(Math.abs(cost - Math.min(...costs)) < 1e-10)
  assert.ok(Math.abs(result.gvf! - (1 - cost / sse(values))) < 1e-12)
})

void test('standard deviation uses population intervals about the mean and clips outer bounds', () => {
  const result = classifyNumericSeries([-2, -1, 0, 1, 2], { method: 'stddev', k: 4 })
  assert.deepEqual(result.assignments, [1, 2, 3, 3, 4])
  const [min, low, center, high, max] = result.breaks
  assert.equal(min, -2)
  assert.equal(center, 0)
  assert.equal(max, 2)
  assert.ok(Math.abs(low! + Math.sqrt(2)) < 1e-12)
  assert.ok(Math.abs(high! - Math.sqrt(2)) < 1e-12)
})

void test('all methods filter null, NaN, infinities and explicit nodata, and collapse constants', () => {
  for (const method of classificationMethods) {
    const result = classifyNumericSeries([null, NaN, Infinity, -999, 0, 0], { method, k: 12, nodata: -999 })
    assert.deepEqual(result.breaks, [0, 0])
    assert.deepEqual(result.assignments, [null, null, null, null, 1, 1])
    assert.equal(result.missingCount, 4)
    assert.equal(result.classes[0]?.frequency, 1)
    if (method === 'jenks') assert.equal(result.gvf, 1)
    assert.throws(() => classifyNumericSeries([null, NaN, -999], { method, k: 2, nodata: -999 }), /NO_NUMERIC_VALUES/)
    assert.throws(() => classifyNumericSeries([], { method, k: 2 }), /NO_NUMERIC_VALUES/)
  }
  assert.throws(() => classifyNumericSeries([1], { method: 'equal', k: 1.5 }), /INVALID_REQUEST/)
  assert.equal(classifyNumericSeries([-1e-300, 1e-300], { method: 'jenks', k: 1 }).gvf, 0)
  const overflow = classifyNumericSeries([-Number.MAX_VALUE, 0, Number.MAX_VALUE], { method: 'equal', k: 2 })
  assert.deepEqual(overflow.breaks, [-Number.MAX_VALUE, 0, Number.MAX_VALUE])
  assert.deepEqual(overflow.assignments, [1, 2, 2])
})

void test('GeoJSON columns keep feature order and accept arbitrary exact numeric property keys', () => {
  const feature = (properties: object | null) => ({ type: 'Feature', geometry: null, properties })
  const layer = { type: 'FeatureCollection', features: [feature({ 'Air °C': 7 }), feature(null),
    feature({ 'Air °C': 3 }), feature({ unrelated: 2 })] }
  const values = readNumericColumn(layer, 'Air °C')
  assert.deepEqual(values, [7, null, 3, null])
  assert.deepEqual(classifyNumericSeries(values, { method: 'equal', k: 2 }).assignments, [2, null, 1, null])
  assert.throws(() => readNumericColumn({ ...layer, features: [feature({ 'Air °C': '7' })] }, 'Air °C'), /INVALID_REQUEST/)
})
