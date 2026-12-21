import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { nativeFacts } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { runWorkflowNode } from '../src/workflow-execution.ts'
import { compileGisWorkflowV2, lookupWorkflowToolContract } from '../src/index.ts'
import { extensionFixture, extensionWorkflow, inspectingDispatch } from './fixtures/workflow-extensions.mjs'
import { installProcessing, processingReply, qgisTool } from './fixtures/workflow-qgis.mjs'

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'workflow-qgis-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return extensionFixture(root)
}

test('script and model bind dedicated Processing ports, and adapt a vector edge to the native input', async t => {
  const store = setup(t)
  for (const variant of ['script', 'model']) {
    const item = installProcessing(store, variant)
    store.activate(item)
    const { workflow, expectedBinding } = item
    const [node] = workflow.nodes
    const { input, ...params } = node.params
    node.params = params
    workflow.nodes.push({ kind: 'input', nodeId: 'source', declaredCrs: 'EPSG:26918', declaredUnit: 'meter',
      params: { dataType: 'vector', value: { path: input } } },
    { kind: 'output', nodeId: 'target', params: { dataType: 'vector' } })
    workflow.edges.push({ edgeId: 'source', fromNodeId: 'source', fromPort: 'output', toNodeId: 'extension', toPort: 'input' },
      { edgeId: 'target', fromNodeId: 'extension', fromPort: 'output', toNodeId: 'target', toPort: 'input' })
    const compiled = compileGisWorkflowV2(workflow, store)
    const plan = compiled.nodePlans.find(({ node }) => node.nodeId === 'extension')
    assert.deepEqual(plan.extensionBinding, expectedBinding)
    assert.deepEqual(plan.workflowContract.inputs.map(({ name, dataType, crsPolicy }) => [name, dataType, crsPolicy]),
      [['input', 'vector', 'projected']])
    assert.equal(plan.outputs.output.crs.id, 'EPSG:26918')
    assert.deepEqual(compileGisWorkflowV2(compiled.workflow, { ...store, historicalEvidence: true }), compiled)
    let change = value => value
    const { ctx, agent } = inspectingDispatch((call, invocation) => {
      assert.equal(call.name, qgisTool)
      assert.equal(invocation.pluginId, 'gis-ext-qgis-processing')
      assert.deepEqual(invocation.extensionBinding, expectedBinding)
      assert.deepEqual(JSON.parse(call.arguments), { ...params, input, snapshot_id: expectedBinding.snapshot_id })
      return change(processingReply(call, item))
    })
    const run = () => runWorkflowNode(ctx, agent, { compiled, nodeId: 'extension', runId: 'run',
      bindings: { input: { path: input } } }, AbortSignal.timeout(1000), store.extensions)
    const result = await run()
    assert.equal(result.outputPorts.output.path, params.output)
    assert.equal(result.artifacts[0].metadata.featureCount, 3)
    assert.equal(result.outputPorts.receipt_ref.manifest_sha256, expectedBinding.manifest_sha256)
    change = value => ({ ...value, manifest_sha256: '1'.repeat(64) })
    await assert.rejects(run(), { code: 'APPROVAL_DIGEST_MISMATCH' })
    change = value => ({ ...value, callId: 'other' })
    await assert.rejects(run(), { code: 'TOOL_FAILED' })
    store.activate()
    await assert.rejects(run(), { code: 'APPROVAL_DIGEST_MISMATCH' })
  }
})

test('cross-kind snapshot selections, operator arguments and unapproved Processing parameters fail validation', t => {
  const store = setup(t)
  const script = installProcessing(store, 'script')
  const model = installProcessing(store, 'model')
  const operator = store.install()
  store.activate(script, model, operator)
  const operatorName = 'gis_extension_run_operator'
  assert.throws(() => compileGisWorkflowV2(extensionWorkflow(operatorName, {
    extension_id: script.binding.extension_id, params: { DISTANCE: 10 },
  }), store), { code: 'EXTENSION_WRONG_KIND' })
  assert.equal(lookupWorkflowToolContract(qgisTool, { algorithmId: 'native:buffer' }).contractVersion, '1')
  for (const [item, change, code] of [
    [script, { extension_id: operator.binding.extension_id }, 'EXTENSION_WRONG_KIND'],
    [script, { extension_id: model.binding.extension_id }, 'EXTENSION_WRONG_KIND'],
    [script, { image: 'cpu' }, 'INVALID_EXTENSION_REQUEST'],
    [script, { parameters: { DISTANCE: 0 } }, 'INVALID_EXTENSION_REQUEST'],
    [script, { output: '../outside.gpkg' }, 'INVALID_EXTENSION_REQUEST'],
    [script, { output: 'input.gpkg' }, 'INVALID_EXTENSION_REQUEST'],
    [script, { layer: 'not a layer' }, 'INVALID_EXTENSION_REQUEST'],
    [script, { algorithmId: 'native:buffer' }, 'EXTENSION_MANIFEST_MISMATCH'],
    [model, { parameters: { DISTANCE: 10 } }, 'INVALID_EXTENSION_REQUEST'],
  ]) {
    const workflow = structuredClone(item.workflow)
    Object.assign(workflow.nodes[0].params, change)
    assert.throws(() => compileGisWorkflowV2(workflow, store), { code })
  }
  const forged = installProcessing(store, 'script', { payload: { 'adapter.py': Buffer.from('# generic operator') } })
  store.activate(forged)
  assert.throws(() => compileGisWorkflowV2(forged.workflow, store), { code: 'EXTENSION_WRONG_KIND' })
  store.activate(script)
  const frozen = compileGisWorkflowV2(script.workflow, store).workflow
  store.revoke({ by: 'snapshotId', value: script.binding.snapshot_id, trustDomain: 'local-authoring' })
  assert.throws(() => compileGisWorkflowV2(frozen, store), { code: 'EXTENSION_REVOKED' })
  assert.deepEqual(compileGisWorkflowV2(frozen, { historicalEvidence: true }).workflow, frozen)
})

test('standard Processing uses the existing native workflow receipt', async () => {
  const workflow = extensionWorkflow(qgisTool, {
    algorithmId: 'native:buffer', input: 'input.gpkg', output: 'result.gpkg', layer: 'parcels', parameters: { DISTANCE: 10 },
  })
  Object.assign(workflow.nodes[0], { declaredCrs: 'EPSG:26918', declaredUnit: 'meter' })
  const digest = '1'.repeat(64)
  const compiled = compileGisWorkflowV2(workflow)
  const { ctx, agent } = inspectingDispatch((call, invocation) => {
    assert.equal(invocation.extensionBinding, undefined)
    const native = {
      success: true, tool: qgisTool, algorithmId: 'native:buffer', pluginVersion: '0.1.0', sessionId: 'session', callId: call.id,
      assetSnapshotDigest: digest, recipeSha256: digest, recipeId: null, parametersHash: digest,
      backend: { providerId: 'qgis-processing', identity: digest, schemaHash: digest }, qc: { status: 'PASS' },
      scientificValidation: 'UNVERIFIED', input: { sha256: digest }, output: { path: 'result.gpkg', sha256: digest, sizeBytes: 12 },
    }
    const workbench = { tool: qgisTool, plugin: 'gis-ext-qgis-processing', sessionId: 'session', callId: call.id }
    return { ...native, workbench, verifiedFacts: nativeFacts(native, workbench) }
  })
  const result = await runWorkflowNode(ctx, agent, { compiled, nodeId: 'extension', runId: 'run' }, AbortSignal.timeout(1000))
  assert.equal(result.verified, true)
  assert.equal(result.qgisProcessing, undefined)
  assert.equal(result.artifacts[0].path, 'result.gpkg')
  assert.equal(result.verifiedFacts.find(fact => fact.name === 'fileBytes').value, 12)
})
