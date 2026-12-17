import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Group, Vector3 } from 'three'
import { alignModel, pickPosition } from '../src/frame.mjs'

test('Z-up scene keeps node placement and round-trips to survey coordinates', () => {
  const model = new Group()
  const node = new Group()
  node.position.set(1, 2, 3)
  model.add(node)
  alignModel(model, 'Z')
  const hit = node.localToWorld(new Vector3(99, -102, 12))
  assert.ok(hit.distanceTo(new Vector3(100, 15, 100)) < 1e-10)
  assert.deepEqual(pickPosition(hit, [167365, 3964795, 71.75]).map(n => n.toFixed(6)),
    ['167465.000000', '3964695.000000', '86.750000'])
})

test('standard Y-up glTF retains its scene and existing pick convention', () => {
  const model = new Group()
  alignModel(model, 'Y')
  const hit = model.localToWorld(new Vector3(-7, 3, 5))
  assert.deepEqual(hit.toArray(), [-7, 3, 5])
  assert.deepEqual(pickPosition(hit, [10, 20, 30]), [3, 15, 33])
  assert.throws(() => alignModel(model, 'X'), /INVALID_MODEL_AXIS/)
})
