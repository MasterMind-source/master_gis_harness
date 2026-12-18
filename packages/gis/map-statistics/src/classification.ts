/** Display-only equal-width intervals for exact nonnegative area integers. */
export type AreaField = 'ALAND' | 'AWATER'
export type AreaRecord = { geoid: string; usps: string; name: string; ALAND: number; AWATER: number }

function formatKm2(numerator: bigint, denominator: bigint) {
  // One thousandth of a square kilometre is 1,000 square metres.
  const thousandths = (numerator + 500n * denominator) / (1000n * denominator)
  return `${thousandths / 1000n}.${(thousandths % 1000n).toString().padStart(3, '0')}`
}

export function classifyAreas(records: AreaRecord[], field: AreaField, requestedClasses: number) {
  const values = records.map(row => row[field])
  const minimumM2 = Math.min(...values)
  const maximumM2 = Math.max(...values)
  const extent = BigInt(maximumM2) - BigInt(minimumM2)
  const count = extent === 0n ? 1 : requestedClasses
  const denominator = BigInt(count)
  const start = BigInt(minimumM2) * denominator
  const classes = Array.from({ length: count }, (_, index) => {
    const lower = start + BigInt(index) * extent
    const upper = lower + extent
    const upperInclusive = index + 1 === count
    return {
      index: index + 1,
      lower: { numeratorM2: lower.toString(), denominator: count },
      upper: { numeratorM2: upper.toString(), denominator: count },
      upperInclusive, count: 0, areaSumM2: 0,
      labelKm2: `[${formatKm2(lower, denominator)}, ${formatKm2(upper, denominator)}${upperInclusive ? ']' : ')'}`,
    }
  })
  const assignments = records.map((row) => {
    const scaled = (BigInt(row[field]) - BigInt(minimumM2)) * denominator
    const index = extent === 0n ? 0 : Math.min(Number(scaled / extent), count - 1)
    const bin = classes[index]
    if (!bin) throw new RangeError('Area outside computed interval range')
    bin.count += 1
    bin.areaSumM2 += row[field]
    return { ...row, classIndex: bin.index }
  })
  return { minimumM2, maximumM2, classes, assignments, areaSumM2: values.reduce((total, value) => total + value, 0) }
}
