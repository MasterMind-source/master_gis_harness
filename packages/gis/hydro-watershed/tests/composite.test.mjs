/** The DEM tool and the flow-bundle tool have mutually exclusive destinations. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply } from '../src/index.ts'

test('mixed watershed destinations fail before sandbox admission with the exact DEM arguments', async t => {
  let tool
  apply({ effect: mount => t.after(mount()), tools: { register(definition) { tool = definition; return () => {} } } }, {
    python: '/usr/bin/python3', trustedRoots: ['/workspace'], gdalVersion: '3.11.5', pyshedsVersion: '0.5',
    maxFileBytes: 1024, maxCells: 1024, maxOutputBytes: 4096, memoryBytes: 2 ** 30, timeoutMs: 1000,
  })
  assert.match(tool.parameters.properties.output_dir.description, /Flow-bundle mode only/u)
  const composite = { inputs: ['data/dem.tif'], output: 'runs/basin.tif', options: { row: 9, column: 5, waterLevelM: 104 } }
  await assert.rejects(tool.execute({ composite, output_dir: 'old' }, {}),
    { code: 'INVALID_REQUEST', message: /composite.output.*basin.tif.*waterLevelM.*Omit output_dir/u })
  await assert.rejects(tool.execute({ composite: { ...composite, output: '../escape.tif' } }, {}), { code: 'INVALID_REQUEST' })
})
