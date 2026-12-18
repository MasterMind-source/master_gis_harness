import { expect, it } from 'vitest'
import { emitReceiptV2, producerReceipt, producerReceiptV1 } from '../src/index.ts'
import snapshots from './v63-receipts.json' with { type: 'json' }

function workerResult<T extends { tool: string; verifiedFacts: object; receiptVersion: string; deliveryCard: string }>(snapshot: T) {
  const { verifiedFacts, receiptVersion, deliveryCard, ...result } = snapshot
  it('replays the recorded ' + snapshot.tool + ' native receipt', () => {
    expect(emitReceiptV2(result)).toEqual({ ...result, verifiedFacts, receiptVersion, deliveryCard })
    expect(read(snapshot)).toEqual(snapshot)
  })
  return result
}
const surface = workerResult(snapshots.surface)
const flow = workerResult(snapshots.flow)
const basin = workerResult(snapshots.basin)

function read(value: { tool: string; [key: string]: unknown }, reader = producerReceipt) {
  const id = value.tool + '-call'
  return reader([
    { seq: 1, type: 'tool/call', data: { name: value.tool, callId: id } },
    { seq: 2, type: 'tool/result', data: { message: { toolCallId: id, isError: false,
      content: [{ type: 'text', text: JSON.stringify(value) }] } } },
  ], id, 'v63', (code) => { throw new Error(code) })
}

it('V6.3 DSM rejects 740 × 530 and renders the verified grid in metres', () => {
  const result = emitReceiptV2(surface)
  expect(read(result).deliveryCard).toBe('extentWidthM=370 m (DSM grid width)\nextentHeightM=530 m (DSM grid height)')
  expect(() => read({ ...result, deliveryCard: '740 m × 530 m' })).toThrow('PRODUCER')
  result.verifiedFacts[0]!.value = 740
  expect(() => read(result)).toThrow('PRODUCER')
  expect(() => emitReceiptV2({ ...surface, grid: { ...surface.grid, width: 148 } })).toThrow()
})

it('V6.3 separates flagged interior cells from edge cells and the selected basin', () => {
  const result = emitReceiptV2(flow)
  expect(read(result).deliveryCard).toBe([
    'potentiallyTruncatedCells=3319 cells (Cell or upstream contributor touches grid or NoData boundary)',
    'edgeCells=892 cells (Flagged cells on the outer DEM perimeter)',
    'interiorCells=2427 cells (Flagged cells inside the DEM perimeter)',
  ].join('\n'))
  expect(() => read({ ...result, deliveryCard: 'edgeCells=3319 cells' })).toThrow('PRODUCER')
  result.verifiedFacts[1]!.value = 3319
  expect(() => read(result)).toThrow('PRODUCER')
  expect(() => emitReceiptV2({ ...flow, qc: { ...flow.qc, edgeCells: 3319 } })).toThrow()
  for (const boundaryTruncated of [false, true]) {
    const value = emitReceiptV2({ ...basin, qc: { ...basin.qc, boundaryTruncated } })
    expect(read(value).deliveryCard).toContain('selectedBasinTruncated=' + String(boundaryTruncated))
    expect(value.verifiedFacts[0]?.value).toBe(boundaryTruncated)
  }
})

it('binds the canonical readback to all artifact digests and the successful native invocation', () => {
  const result = emitReceiptV2(flow)
  const reordered = emitReceiptV2({ ...flow, qc: Object.fromEntries(Object.entries(flow.qc).reverse()) })
  expect(result.verifiedFacts).toEqual(reordered.verifiedFacts)
  for (const fact of result.verifiedFacts) {
    expect(typeof fact.value).toBe('number')
    expect(typeof fact.name).toBe('string')
    expect(fact.unit).toBe('cells')
    expect(typeof fact.definition).toBe('string')
    expect(fact.formulaVersion).toBe('1')
    expect(typeof fact.sourceField).toBe('string')
    expect(fact.readbackHash).toMatch(/^[a-f0-9]{64}$/)
  }
  const changed = { sha256: 'b'.repeat(64) }
  for (const patch of [
    { tool: 'forged' }, { plugin: 'gis-forged' }, { pluginVersion: '9' }, { sessionId: 'x' }, { callId: 'x' },
    { receiptVersion: 'gis.receipt.v3' }, { verifiedFacts: [] }, { execution: { state: 'failed' } },
    { output: { ...result.output, ...changed } },
    { artifacts: { ...flow.artifacts, boundaryFlags: { ...flow.artifacts.boundaryFlags, ...changed } } },
    { qc: { ...flow.qc, readbackPassed: false } }, { qc: { ...flow.qc, edgeCells: 891, interiorCells: 2428 } },
  ]) expect(() => read({ ...result, ...patch })).toThrow()
  expect(() => read(result, producerReceiptV1)).toThrow()
  expect(() => read(flow)).toThrow()
  expect(() => emitReceiptV2({ ...flow, tool: 'unknown' })).toThrow()
})
