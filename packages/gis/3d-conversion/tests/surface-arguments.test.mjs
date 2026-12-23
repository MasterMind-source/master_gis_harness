import assert from 'node:assert/strict'
import { test } from 'node:test'
import { surfaceParameters } from '../src/contract.ts'
import { ModelRunner } from '../src/runner.ts'

test('surface conversion identifies the registered ID and GeoTIFF digest', async () => {
  const workspaceRoot = process.cwd()
  const session = { id: 'surface-test', header: { cwd: workspaceRoot } }
  const policy = { workspaceRoot, mode: 'workspace-write' }
  const context = { sessions: new Map([[session.id, session]]), sandboxPolicy: { resolve: () => policy } }
  const runner = new ModelRunner(context, {
    workspaceRoot, datasets: [], frames: [],
    surfaces: [{ id: 'terrain', path: 'runs/dsm.tif', revision: 'a'.repeat(64), heightReference: 'Local metres' }],
    maxInputBytes: 16_000_000, maxOutputBytes: 24_000_000, maxVertices: 150_000, maxTriangles: 300_000,
    timeoutMs: 30_000,
  })

  assert.match(surfaceParameters.dataset_ref.description, /registered surface ID/u)
  assert.match(surfaceParameters.revision.description, /GeoTIFF file SHA-256/u)
  await assert.rejects(runner.executeSurface({ dataset_ref: 'runs/dsm.tif', revision: '1:2:3', output_dir: 'mesh' }, {
    agent: { id: session.id, session }, signal: AbortSignal.timeout(1000),
  }), { code: 'INVALID_ARGUMENT', message: /registered surface ID.*GeoTIFF SHA-256.*assets directory/u })
})
