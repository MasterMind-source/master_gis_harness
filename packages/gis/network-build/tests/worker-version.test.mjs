import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Config } from '../src/index.ts'
import { NetworkRunner } from '../src/runner.ts'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const graphId = 'sha256:' + 'a'.repeat(64)
const args = {
  input: 'roads.gpkg', layer: 'roads', outputDir: 'graph', sourceIdField: 'edge_id',
  topology: { mode: 'PRENODED', snapToleranceM: 0, coordinatePrecisionM: 0.001 },
  levels: { levelField: 'level', bridgeField: null, tunnelField: null, valueMap: { '0': '0' } },
  direction: { field: 'direction', valueMap: { both: 'BOTH' } },
  cost: { metric: 'length', unit: 'm', speedField: null, speedUnit: null, interpolation: 'uniform_per_arc' },
  turns: { status: 'UNKNOWN', input: null, layer: null, uTurn: 'ALLOW' },
  limits: { maxInputBytes: 4096, maxFeatures: 1, maxNodes: 2, maxArcs: 2, timeoutMs: 5000 },
}

for (const [probeVersion, runtimeVersion, accepted] of [
  ['3.6.1', '3.6.1', true], ['3.7', '3.7', true], ['3.6.1', '3.7', false],
]) {
  test(`NetworkX probe ${probeVersion}, execution ${runtimeVersion}: ${accepted ? 'accepts match' : 'rejects drift'}`, async t => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'network-build-version-test-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const workspaceRoot = join(root, 'workspace')
    const backendRoot = join(root, 'backend')
    const runs = join(workspaceRoot, 'runs')
    await mkdir(runs, { recursive: true })
    await mkdir(backendRoot)
    const graph = Buffer.alloc(72)
    graph.write('SQLite format 3\x00')
    graph.write('GPKG', 68)
    await writeFile(join(workspaceRoot, args.input), graph)

    const session = { id: 'session', header: { cwd: workspaceRoot } }
    const runner = new NetworkRunner({
      sessions: new Map([[session.id, session]]),
      sandboxPolicy: { resolve: () => ({ workspaceRoot, mode: 'workspace-write' }) },
    }, Config({ workspaceRoot, backendRoot, datasets: [{
      path: args.input, layer: args.layer, idField: args.sourceIdField, levelField: args.levels.levelField,
      directionField: args.direction.field, licenseRef: 'ODbL', sourceUrl: 'https://example.test/roads',
      acquiredAt: '2026-12-30T00:00:00Z', turnsStatus: 'UNKNOWN',
    }] }))
    const worker = t.mock.method(runner, 'worker', async (stage, _signal, probe) => {
      if (probe) return { status: 'ready', networkx: probeVersion }
      const qc = { structural: 'PASS', scientific: 'UNVERIFIED', weak_components: 1, strong_components: 1,
        dangling_nodes: 0, disconnected: false, limitations: [] }
      const counts = { nodes: 2, arcs: 2, weak_components: 1, strong_components: 1, turns: 0 }
      const qcFile = JSON.stringify({ ...qc, readback: true, counts })
      const entry = (path, bytes) => ({ path, sha256: sha(bytes), bytes: Buffer.byteLength(bytes) })
      const manifest = JSON.stringify({ graph_id: graphId, source: { sha256: sha(graph) }, counts,
        backend: { graph: { name: 'NetworkX', version: runtimeVersion } },
        files: { graph: entry('graph.gpkg', graph), qc: entry('qc.json', qcFile) } })
      const artifacts = await Promise.all(Object.entries({ 'graph.gpkg': graph, 'qc.json': qcFile, 'manifest.json': manifest })
        .map(async ([name, bytes]) => {
          await writeFile(join(stage, 'out', name), bytes)
          const { sha256, bytes: size } = entry(name, bytes)
          return { name, sha256, bytes: size }
        }))
      return { status: 'ok', networkx: runtimeVersion, graph_id: graphId, qc, artifacts }
    })
    const publish = t.mock.method(runner, 'publish', async () => {})
    await runner.preflight()
    const sessionExec = { agent: { id: session.id, session }, signal: AbortSignal.timeout(5000), callId: 'invalid' }
    for (const valueMap of [{ 0: 0 }, { 0: 'GROUND' }, { road_level: { 0: '0' } }]) {
      await assert.rejects(runner.execute({ ...args, levels: { ...args.levels, valueMap } }, sessionExec),
        { code: 'LEVEL_UNKNOWN', message: /levels.valueMap.*"0":"0".*bridgeField.*tunnelField/u })
    }
    const result = runner.execute(args, { agent: { id: session.id, session }, signal: AbortSignal.timeout(5000), callId: 'call' })
    if (accepted) {
      const receipt = await result
      assert.equal(receipt.status, 'SUCCEEDED')
      assert.equal(publish.mock.callCount(), 1)
      const manifest = JSON.parse(publish.mock.calls[0].arguments[3].get('manifest.json'))
      assert.equal(manifest.backend.graph.version, runtimeVersion)
    } else {
      await assert.rejects(result, { code: 'BACKEND_UNAVAILABLE' })
      assert.equal(publish.mock.callCount(), 0)
      assert.deepEqual(await readdir(runs), [])
    }
    assert.deepEqual(worker.mock.calls.map(call => call.arguments[2]), [true, false])
  })
}
