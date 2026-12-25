/** Studio selection validation before admission to the sandbox. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import GisDataPreview, { selectionPolicySchema } from '@deepseek-ai/dsh-gis-data-preview'
import { selectedFeatures, selectionFeatureLimit } from '../src/selection.ts'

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

void test('applies the preview feature policy before sending the same FIDs to production', () => {
  const fids = Array.from({ length: 9 }, (_, i) => String(17 + i))
  const selection = { ...snapshot, fid: 17, fids }
  const { selectionPolicy } = GisDataPreview.Config({
    python: '/usr/bin/python3', workspaceRoot: '/tmp',
    selectionPolicy: { maxDetailFeatures: 12, maxDetailAttributes: 2 },
  })
  assert.deepEqual(selectionPolicy, { maxDetailFeatures: 12, maxDetailAttributes: 2 })
  assert.equal(selectionFeatureLimit(), selectionPolicySchema.parse(undefined).maxDetailFeatures)
  assert.equal(selectedFeatures(snapshot, selection), undefined)
  assert.deepEqual(selectedFeatures(snapshot, selection, selectionPolicy), fids)
  for (const maxDetailFeatures of [0, 1.5, 33]) {
    assert.equal(selectionPolicySchema.safeParse({ maxDetailFeatures }).success, false)
    assert.equal(selectedFeatures(snapshot, selection, { maxDetailFeatures }), undefined)
  }

  const script = `
from pathlib import Path
import json
import sys
gis = Path.cwd().parents[1]
sys.path[:0] = [str(gis / name / 'src') for name in (
    'map-layout', 'map-production', 'map-assets', 'map-atlas', 'map-labeling', 'map-styling',
)] + [str(gis / 'qgis-studio' / 'workers')]
from pipeline import selected_ids, selection_feature_limit
from safe_xml import Refusal
data = json.load(sys.stdin)
binding, change, policy = data['binding'], data['change'], data['selectionPolicy']
digest = binding['snapshot']['dataDigest']
assert selected_ids(binding, change, digest, lambda fid: True,
                    selection_feature_limit({'selectionPolicy': policy})) == change['fids']
for limit in (None, 0, 1.5, 33, True):
    try:
        policy = {} if limit is None else {'selectionPolicy': {'maxDetailFeatures': limit}}
        selected_ids(binding, change, digest, lambda fid: True, selection_feature_limit(policy))
    except Refusal as error:
        assert error.code == 'INVALID_SELECTION'
    else:
        raise AssertionError(limit)
`
  execFileSync(process.env.GIS_BACKEND_PYTHON ?? '/usr/bin/python3', ['-B', '-c', script], {
    cwd: import.meta.dirname, input: JSON.stringify({ binding: { snapshot }, change: { selection, fids }, selectionPolicy }),
  })
})
