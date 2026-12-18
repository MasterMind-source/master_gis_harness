import { expect, it } from 'vitest'
import { producerReceiptV1 } from '../src/receipt.ts'

const context = { sessionId: 's', callId: 'c' }
const raster = { tool: 'raster.algebra', plugin: 'gis-raster-algebra', context, success: true, executionId: 'run',
  output: { path: 'runs/a/image.tif', sha256: 'a'.repeat(64) }, backend: { network: 'disabled' },
  qc: { readbackVerified: true, inputHashesVerified: true } }
function check(value: { tool: string }, duplicate = false) {
  const call = { type: 'tool/call', seq: 1, data: { callId: 'c', name: value.tool } }
  const result = { type: 'tool/result', seq: 2, data: { message: { toolCallId: 'c', isError: false,
    content: [{ type: 'text', text: JSON.stringify(value) }] } } }
  return producerReceiptV1(duplicate ? [call, result, result] : [call, result], 'c', 's', (code) => { throw new Error(code) })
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
