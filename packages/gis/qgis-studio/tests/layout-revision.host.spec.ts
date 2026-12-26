/** Model-facing JSON admission for single-page layout revisions. */
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { z } from 'zod'
import {
  layoutRevisionSchema, qgisLayoutRevisionWorker, validateLayoutRevision,
  type LayoutRevision, type LayoutRevisionOperation,
} from '../src/index.ts'

const itemId = '68b3768a-2553-4589-a555-701f074f6800'
const operation: LayoutRevisionOperation = { itemId, dxMm: -20, dyMm: 20, dwMm: -10, dhMm: 10, fontSizeDeltaPt: 4 }
const revision: LayoutRevision = {
  baseDigest: 'a'.repeat(64), revision: 1, layoutId: 'layout_1', operations: [operation],
}

function withOperation(change: object): object {
  return { ...revision, operations: [{ ...operation, ...change }] }
}

it('exports the JSON schema and the packaged standalone worker', () => {
  expect(z.toJSONSchema(layoutRevisionSchema)).toMatchObject({
    type: 'object', additionalProperties: false,
    required: ['baseDigest', 'revision', 'layoutId', 'operations'],
    properties: {
      operations: { minItems: 1, maxItems: 32, items: { additionalProperties: false, required: ['itemId'] } },
    },
  })
  expect(qgisLayoutRevisionWorker).toBe(fileURLToPath(new URL('../workers/layout_revision.py', import.meta.url)))
  expect(existsSync(qgisLayoutRevisionWorker)).toBe(true)
})

it('accepts inclusive bounds and independently optional deltas', () => {
  expect(validateLayoutRevision(revision)).toEqual(revision)
  const font = { ...revision, operations: [{ itemId, fontSizeDeltaPt: -4 }] }
  expect(validateLayoutRevision(font)).toEqual(font)
  const operations = Array.from({ length: 32 }, (_, i) => ({
    itemId: `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`, dxMm: 0.125,
  }))
  const full = { ...revision, operations }
  expect(validateLayoutRevision(full)).toEqual(full)
  expect(layoutRevisionSchema.safeParse({ ...revision, operations: [...operations, operation] }).success).toBe(false)
})

it.each(['baseDigest', 'revision', 'layoutId', 'operations'])('requires binding field %s', (key) => {
  const without = Object.fromEntries(Object.entries(revision).filter(([field]) => field !== key))
  expect(() => validateLayoutRevision(without)).toThrow(z.ZodError)
})

it.each([
  { baseDigest: 'a'.repeat(63) }, { baseDigest: 'A'.repeat(64) }, { baseDigest: '/tmp/baseline.qpt' },
  { revision: 0 }, { revision: -1 }, { revision: 1.5 }, { revision: '1' }, { revision: Number.MAX_SAFE_INTEGER + 1 },
  { layoutId: '' }, { layoutId: '../layout.qpt' }, { layoutId: 'C:\\layout.qpt' }, { layoutId: 'layout_1\n' },
  { operations: [] }, { operations: {} }, { operations: [null] },
  { operations: [{ itemId }] }, { operations: [{ itemId, dxMm: 0, dyMm: -0 }] },
  { operations: [operation, { itemId: itemId.toUpperCase(), dyMm: 1 }] },
  { pageIndex: 0 }, { atlas: false }, { path: 'layout.qpt' }, { extra: true },
])('rejects invalid bindings and root fields %j', (change) => {
  expect(() => validateLayoutRevision({ ...revision, ...change })).toThrow(z.ZodError)
})

it.each([
  { itemId: '{' + itemId + '}' }, { itemId: '../item' }, { itemId: itemId + '\n' },
  { dxMm: 20.01 }, { dyMm: -20.01 }, { dwMm: 10.01 }, { dhMm: -10.01 }, { fontSizeDeltaPt: 4.01 },
  { dxMm: Number.NaN }, { dyMm: Number.POSITIVE_INFINITY }, { dwMm: true }, { dhMm: '2' }, { fontSizeDeltaPt: null },
  { dxMm: '[% $x %]' }, { dyMm: undefined }, { xMm: 10 }, { rotation: 45 },
  { visibility: true }, { visible: false }, { text: 'new title' }, { content: '<b>title</b>' },
  { expression: '$geometry' }, { style: 'red' }, { layers: ['roads'] }, { path: '/tmp/style.qml' }, { page: 1 },
])('rejects disallowed item deltas and fields %j', (change) => {
  expect(layoutRevisionSchema.safeParse(withOperation(change)).success).toBe(false)
})

it('rejects an own prototype key at either object level', () => {
  const prototypeKey: unknown = JSON.parse('{"__proto__": {}}')
  if (typeof prototypeKey !== 'object' || prototypeKey === null) throw new Error('Expected a JSON object')
  expect(layoutRevisionSchema.safeParse({ ...revision, ...prototypeKey }).success).toBe(false)
  expect(layoutRevisionSchema.safeParse(withOperation(prototypeKey)).success).toBe(false)
})
