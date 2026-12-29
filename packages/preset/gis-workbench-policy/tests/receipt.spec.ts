import { expect, it } from 'vitest'
import { nativeFacts, renderVerifiedFacts } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { producerReceipt, producerReceiptV1 } from '../src/receipt.ts'

const context = { sessionId: 's', callId: 'c' }
const raster = { tool: 'raster.algebra', plugin: 'gis-raster-algebra', context, success: true, executionId: 'run',
  output: { path: 'runs/a/image.tif', sha256: 'a'.repeat(64) }, backend: { network: 'disabled' },
  qc: { readbackVerified: true, inputHashesVerified: true } }
function check(value: { tool: string }, duplicate = false, read = producerReceiptV1) {
  const call = { type: 'tool/call', seq: 1, data: { callId: 'c', name: value.tool } }
  const result = { type: 'tool/result', seq: 2, data: { message: { toolCallId: 'c', isError: false,
    content: [{ type: 'text', text: JSON.stringify(value) }] } } }
  return read(duplicate ? [call, result, result] : [call, result], 'c', 's', (code) => { throw new Error(code) })
}
it('binds algebra context and top-level style identities', () => {
  expect(check(raster)).toMatchObject(context)
  const style = { ...context, success: true, tool: 'map.create_style', pluginVersion: '1.0.0', qc: { readbackPassed: true } }
  expect(check(style)).toMatchObject(context)
  expect(() => check({ ...style, style: { schemaVersion: 99 } } as typeof style)).toThrow()
})
it('refuses conflicting or partial identities, unknown producers, unreviewed versions and duplicate results', () => {
  for (const patch of [{ sessionId: 'x' }, { context: { callId: 'c' } }, { tool: 'forged' }, { pluginVersion: '2' }, { qc: {} }]) {
    expect(() => check({ ...raster, ...patch })).toThrow()
  }
  expect(() => check(raster, true)).toThrow()
})

const chartIdentity = { ...context, tool: 'map.statistics.chart', plugin: 'gis-map-statistics' }
const chartFile = { path: 'charts/chart.png', sha256: 'a'.repeat(64), sizeBytes: 70, format: 'png', mediaType: 'image/png' }
const chart = { ...chartIdentity, schema_id: 'gis-harness/statistical-chart-receipt@1.0',
  chartMetadata: { ...chartFile, path: 'charts/chart.json' }, outputs: [chartFile],
  qc: { status: 'PASSED', readbackPassed: true }, summary: { n: 2 } }

it('binds native and workbench chart receipts to the invocation and preserves all output claims', () => {
  expect(check(chart, false, producerReceipt)).toEqual(chart)
  expect(() => check(chart)).toThrow('PRODUCER')
  const verifiedFacts = nativeFacts(chart, chartIdentity) ?? []
  expect(verifiedFacts).toHaveLength(1)
  const wrapped = { ...chart, workbench: chartIdentity, receiptVersion: 'gis.receipt.v2',
    verifiedFacts, deliveryCard: renderVerifiedFacts(verifiedFacts) }
  expect(check(wrapped, false, producerReceipt)).toEqual(wrapped)
  const withoutVerifiedFacts = { ...wrapped, verifiedFacts: [] }
  expect(() => check(withoutVerifiedFacts, false, producerReceipt)).toThrow('PRODUCER')
})

it('refuses chart receipts with a conflicting identity, invalid output claims or incomplete readback', () => {
  for (const patch of [{ plugin: 'forged' }, { sessionId: 'foreign' }, { callId: 'foreign' }, { schema_id: 'unknown' },
    { qc: { status: 'PASSED' } }, { qc: { status: 'PASSED', readbackPassed: false } },
    { outputs: [{ ...chartFile, sha256: 'invalid' }] }, { output: chartFile }]) {
    expect(() => check({ ...chart, ...patch }, false, producerReceipt)).toThrow('PRODUCER')
  }
})
