import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import { outputSchema, checkSetout, workflowContract } from '../src/index.ts'
import { governance, publicationEvidence } from '../src/v8.ts'

const approval = { crs: 'LOCAL:GRID', orientationRef: 'survey-control' }
const design = {
  schema_version: '1', crs: approval.crs, axis_order: 'E_N', linear_unit: 'm',
  angle_convention: 'clockwise_from_grid_north', distance_type: 'grid_horizontal',
  orientation_ref: approval.orientationRef, backsight_tolerance_rad: 1e-6,
  station: { id: 'S', easting_m: 1000, northing_m: 500 },
  backsight: { id: 'B', easting_m: 1000, northing_m: 600, azimuth_rad: 0 },
  targets: [
    { id: 'E', easting_m: 1003, northing_m: 504 },
    { id: 'W', easting_m: 998, northing_m: 500 },
  ],
}

test('real QGIS setout readback checks every design coordinate, angle and distance', () => {
  const bytes = execFileSync('/usr/bin/python3', ['-B', '-c',
    'import json, sys; from qgis.core import QgsPointXY; from backend import calculate; ' +
    'design, approval = json.load(sys.stdin); print(json.dumps(calculate(QgsPointXY, design, approval)))'], {
    cwd: new URL('../src/', import.meta.url), input: JSON.stringify([design, approval]),
  })
  const detail = JSON.parse(bytes)
  const checked = checkSetout(detail, design, approval)
  assert.ok(checked)
  assert.equal(checked.results[0].distanceM, 5)
  assert.equal(checked.results[1].azimuthRad, 3 * Math.PI / 2)
  assert.doesNotThrow(() => valueSchemaSpecToJsonSchema(outputSchema))
  const evidence = publicationEvidence('runs/fixture/setout.json', bytes,
    [['targets', checked.results.length, 'points', 'Checked targets', 'statistics.targetCount']])
  assert.equal(evidence.verifiedFacts[0].readbackHash, createHash('sha256').update(bytes).digest('hex'))
  assert.equal(workflowContract.outputs[0].unitPolicy, 'meter')
  assert.deepEqual(governance, { workload: 'standard', cpuThreads: 1 })
  assert.equal(checkSetout(detail, design, { ...approval, crs: 'LOCAL:DIFFERENT' }), undefined)
  for (const mutation of [{ eastingM: 997 }, { relativeAngleRad: 0.1 }, { distanceM: 3 }, { targetId: 'S' }]) {
    const damaged = { ...detail, results: [detail.results[0], { ...detail.results[1], ...mutation }] }
    assert.equal(checkSetout(damaged, design, approval), undefined)
  }
})
