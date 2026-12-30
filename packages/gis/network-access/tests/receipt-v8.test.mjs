import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parameters } from '../src/contract.ts'
import { artifactReceipt, governance } from '../src/v8.ts'

test('facility selection uses the graph nodes layer and its exact ID', () => {
  assert.match(parameters.facility.properties.nodeId.description, /facility.nodeId.*nodes.node_id.*graph.gpkg.*Never use probe/u)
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
