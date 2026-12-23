import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parameterSchemaSpecToJsonSchema, validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import { output, parameters } from '../src/contract.ts'
import { NetworkRunner } from '../src/runner.ts'
import { artifactReceipt, governance } from '../src/v8.ts'

test('routing turn declarations accept only request fields and publish evidence at the result root', () => {
  const schema = parameterSchemaSpecToJsonSchema({ turns: parameters.turns })
  const turns = { status: 'EXPLICIT_NONE_DECLARED', input: null, layer: null, uTurn: 'ALLOW' }
  assert.deepEqual(validateJsonSchemaValue(schema, { turns }), [])
  assert.match(validateJsonSchemaValue(schema, { turns: { ...turns, success: true } }).join('\n'), /turns.success/)
  const keys = valueSchemaSpecToJsonSchema(output).properties
  for (const key of ['success', 'receiptVersion', 'output', 'verifiedFacts', 'deliveryCard',
    'tool', 'plugin', 'pluginVersion', 'sessionId', 'callId', 'manifest_path']) {
    assert.ok(Object.hasOwn(keys, key), key)
  }
})

test('field mismatches name the registered fields after checking Session access', async () => {
  const workspace = '/workspace'
  const session = { id: 'session', header: { cwd: workspace } }
  const context = {
    sessions: new Map([[session.id, session]]),
    sandboxPolicy: { resolve: () => ({ workspaceRoot: workspace, mode: 'workspace-write' }) },
  }
  const runner = new NetworkRunner(context, {
    workspaceRoot: workspace, backendRoot: '/backend',
    datasets: [{ path: 'data/roads.gpkg', layer: 'roads', idField: 'edge_id', levelField: 'topo_level',
      directionField: 'oneway', licenseRef: 'ODbL', sourceUrl: 'https://www.openstreetmap.org/copyright',
      acquiredAt: '2026-12-22T05:02:01Z', turnsStatus: 'EXPLICIT_NONE_DECLARED' }],
  })
  const args = {
    input: 'data/roads.gpkg', layer: 'roads', outputDir: 'graph', sourceIdField: 'id',
    levels: { levelField: 'level', bridgeField: null, tunnelField: null, valueMap: { '0': '0' } },
    direction: { field: 'direction', valueMap: { yes: 'FWD', no: 'BOTH', '-1': 'REV' } },
  }
  const execution = { agent: { id: session.id, session } }
  await assert.rejects(runner.execute(args, execution), {
    code: 'PATH_DENIED', message: /edge_id for source IDs.*topo_level for levels.*oneway for directions/,
  })
  await assert.rejects(runner.execute({ ...args, layer: 'unregistered' }, execution), {
    code: 'PATH_DENIED', message: 'PATH_DENIED: Use a registered local input and the runs directory in the current writable Session.',
  })
  await assert.rejects(runner.execute(args, { agent: { ...execution.agent, id: 'outsider' } }), {
    code: 'PATH_DENIED', message: 'PATH_DENIED: Use a registered local input and the runs directory in the current writable Session.',
  })
})

test('workflow ports declare authority and the active CPU resource class', () => {
  const { workflowContract } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.ok(Object.keys(workflowContract).length > 0)
  for (const [toolName, declaration] of Object.entries(workflowContract)) {
    assert.equal(declaration.toolName, toolName)
    assert.equal(declaration.resourceClass, governance.workload)
    assert.equal(declaration.authScope, 'workspace')
    assert.equal(declaration.idempotent, declaration.sideEffects === 'read_only')
    assert.ok(declaration.inputs.length && declaration.outputs.length)
  }
  assert.equal(governance.cpuThreads, 1)
})

test('V2 evidence is stable and each fact binds the primary artifact', () => {
  const bytes = Buffer.from('{"count":3}\n')
  const output = { path: 'runs/test/primary.json', sizeBytes: bytes.length, mediaType: 'application/json',
    sha256: createHash('sha256').update(bytes).digest('hex') }
  const metrics = [['count', 3, 'items', 'Readback row count', 'count']]
  const card = artifactReceipt(output, metrics)
  assert.deepEqual(card, artifactReceipt(output, metrics))
  assert.equal(card.receiptVersion, 'gis.receipt.v2')
  assert.equal(card.verifiedFacts[0].readbackHash, output.sha256)
  assert.equal(card.deliveryCard, 'count=3 items (Readback row count)')
})
