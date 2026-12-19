/** Studio selection validation before admission to the sandbox. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { selectedFeatures } from '../src/selection.ts'

const snapshot = { revision: 4, layerId: 'contours.2026', dataDigest: 'a'.repeat(64) }

void test('normalizes the primary and multi-hit FIDs as signed 64-bit IDs', () => {
  assert.deepEqual(selectedFeatures(snapshot, { ...snapshot, fid: 17 }), ['17'])
  assert.deepEqual(selectedFeatures(snapshot, { ...snapshot, fid: 17, fids: ['9223372036854775807', '17', -9] }),
    ['-9', '17', '9223372036854775807'])
})

void test('rejects a different revision, layer or data digest and invalid FID sets', () => {
  const selection = { ...snapshot, fid: 17 }
  for (const patch of [{ revision: 3 }, { layerId: 'other' }, { dataDigest: 'b'.repeat(64) }, { fid: Number.MAX_SAFE_INTEGER + 1 },
    { fids: [17, '17'] }, { fids: [18] }, { fids: [17, '9223372036854775808'] }]) {
    assert.equal(selectedFeatures(snapshot, { ...selection, ...patch }), undefined)
  }
  assert.equal(selectedFeatures(undefined, selection), undefined)
})
