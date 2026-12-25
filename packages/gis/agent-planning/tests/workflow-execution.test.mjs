/** Offline workflow execution through the actual Loader, Agent loop and native executor. */
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { initProfile } from '@deepseek-ai/dsh-app-boot'
import { emitReceiptV2, nativeFacts, renderVerifiedFacts } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import Llm, { createUserMessage } from '@deepseek-ai/dsh-llm'
import PluginManager from '@deepseek-ai/dsh-plugin-manager'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import Session from '@deepseek-ai/dsh-session'
import Projections from '@deepseek-ai/dsh-session-projection'
import Prompt from '@deepseek-ai/dsh-system-prompt'
import * as Native from '@deepseek-ai/dsh-tool-executor-native'
import Tools from '@deepseek-ai/dsh-tools'
import Planning, { compileGisWorkflowV2, extractVerifiedFacts, lookupWorkflowToolContract } from '../src/index.ts'
import { canonicalHash } from '../src/canonical.ts'
import { runWorkflowNode } from '../src/workflow-execution.ts'
import { extensionFixture, extensionReceipt, extensionWorkflow, inspectingDispatch } from './fixtures/workflow-extensions.mjs'

const toolName = 'gis.asset.list'
const plugin = 'gis-asset-registry'
const context = { toolName, sessionId: 'session', callId: 'call' }
const digest = 'a'.repeat(64)
const receipt = emitReceiptV2({
  success: true, plugin, pluginVersion: '0.2.2-rc.1', tool: toolName, callId: context.callId, sessionId: context.sessionId,
  generation: 1, activePackCount: 0, installedPackCount: 0, assetSnapshotDigest: digest,
  profileCount: 0, recipeCount: 0, integrityVerified: true, packs: [], profiles: [], recipes: [],
})
const text = value => ({ type: 'text', text: JSON.stringify(value) })
const fenced = { type: 'text', text: 'Result\n```json\n' + JSON.stringify(receipt) + '\n```' }

test('a native scientific decode accepts the published file reference from the previous node', async () => {
  const tool = 'gis_format_decode'
  const first = 'runs/first.parquet'
  const second = 'runs/second.parquet'
  const draft = extensionWorkflow(tool, { format: 'geoparquet', input_path: 'data/regions.parquet', output_path: first }, 'first')
  draft.name = 'Scientific decode chain'
  draft.nodes.push({ kind: 'tool', nodeId: 'second', toolName: tool, params: { format: 'geoparquet', output_path: second } })
  draft.edges.push({ edgeId: 'decoded-input', fromNodeId: 'first', fromPort: 'artifact_ref', toNodeId: 'second', toPort: 'input_path' })
  const compiled = compileGisWorkflowV2(draft)
  const nativeCalls = []
  const { ctx, agent } = inspectingDispatch(call => {
    const args = JSON.parse(call.arguments)
    nativeCalls.push(args)
    return {
      format: 'geoparquet', image: 'sci', value: { row_count: 5 },
      files: [{ path: args.output_path, size_bytes: 100, sha256: digest }],
      sandbox: { backend: 'L1_OCI', image: 'gis-oci-sci:v9', exitCode: 0, network: 'none', readback_verified: true, durationMs: 5 },
    }
  })
  ctx.tools.executable = () => ({ parameters: { type: 'object', properties: {
    input_path: { type: 'string' }, output_path: { type: 'string' },
    time_slice: { oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string' }] },
  } } })
  const signal = new AbortController().signal
  const published = await runWorkflowNode(ctx, agent, { compiled, nodeId: 'first', runId: 'scientific-chain' }, signal)
  const result = await runWorkflowNode(ctx, agent, { compiled, nodeId: 'second', runId: 'scientific-chain',
    bindings: { input_path: published.outputPorts.artifact_ref } }, signal)
  assert.equal(result.verified, true)
  assert.deepEqual(nativeCalls.map(args => args.input_path), ['data/regions.parquet', first])
  assert.equal(result.outputPorts.artifact_ref.path, second)
  await assert.rejects(runWorkflowNode(ctx, agent, { compiled, nodeId: 'second', runId: 'scientific-chain',
    bindings: { input_path: { kind: 'artifact_ref' } } }, signal), { code: 'INVALID_BINDINGS' })
  assert.equal(nativeCalls.length, 2)
})

test('approved extension metrics preserve explicit dimensions and bind measured values to the readback', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extension-metrics-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { install, activate, extensions } = extensionFixture(root)
  const approved = install()
  activate(approved)
  const compiled = compileGisWorkflowV2(extensionWorkflow('gis_extension_run_operator', {
    capability_tag: 'measure', params: { scale: 1 },
  }), { extensions })
  const metric = { dataset: 'coast', split: 'holdout', name: 'rmse', definition: 'Root mean squared elevation error',
    unit: 'm', formulaVersion: '2', sourceField: 'scores.rmse' }
  const payload = { scores: { rmse: 1.25 }, metricFacts: [metric] }
  const sealed = { ...extensionReceipt(approved.binding), value: payload }
  let reply = sealed
  const { ctx, agent } = inspectingDispatch(() => reply)
  const logs = []
  ctx.logger = () => ({ info: row => logs.push(row) })
  const execute = () => runWorkflowNode(ctx, agent, { compiled, nodeId: 'extension', runId: 'metrics' },
    new AbortController().signal, extensions)
  const result = await execute()
  assert.equal(result.verified, true)
  assert.deepEqual(result.verifiedFacts, [{ ...metric, value: 1.25, sources: ['value'], readbackHash: canonicalHash(payload) }])
  const privateMetric = { ...metric, dataset: 'source:/private/field-data', definition: 'token=SYNTHETIC_ONLY' }
  reply = { ...sealed, value: { ...payload, metricFacts: [privateMetric] } }
  assert.equal((await execute()).verifiedFacts[0].dataset, privateMetric.dataset)
  assert.doesNotMatch(JSON.stringify(logs.at(-1)), /field-data|SYNTHETIC_ONLY/u)
  assert.equal(logs.at(-1).verifiedFacts[0].definition, '[redacted]')
  reply = { ...sealed, value: { ...payload, scores: { rmse: 2.5 } } }
  assert.notEqual((await execute()).verifiedFacts[0].readbackHash, result.verifiedFacts[0].readbackHash)
  for (const invalid of [
    { ...sealed, sandbox: { ...sealed.sandbox, readback_verified: false } },
    { ...sealed, value: { ...payload, scores: { rmse: '1.25' } } },
    ...[{ dataset: '' }, { split: undefined }, { sourceField: 'scores.missing' }, { value: 99 },
      { readbackHash: digest }].map(change => ({ ...sealed, value: { ...payload, metricFacts: [{ ...metric, ...change }] } })),
  ]) {
    reply = invalid
    await assert.rejects(execute(), { code: 'TOOL_FAILED' })
  }
  reply = { ...sealed, manifest_sha256: '0'.repeat(64) }
  await assert.rejects(execute(), { code: 'APPROVAL_DIGEST_MISMATCH' })
  reply = extensionReceipt(approved.binding)
  assert.deepEqual((await execute()).verifiedFacts, [])
})

test('content JSON, fenced text, structured parts and nested values retain distinct source attribution', () => {
  for (const [result, sources] of [
    [{ content: [text(receipt)] }, ['content']],
    [{ content: [fenced] }, ['content']],
    [{ content: [{ type: 'json', data: { receipt } }] }, ['content']],
    [{ value: receipt }, ['value']],
    [{ value: { ...receipt, receiptVersion: undefined, deliveryCard: undefined } }, ['value']],
    [{ value: { result: { receipt } } }, ['value']],
    [{ content: [fenced, text(receipt)], value: { receipt } }, ['content', 'value']],
  ]) {
    const evidence = extractVerifiedFacts(result, context)
    assert.equal(evidence.verified, true)
    assert.equal(evidence.receiptDigests.length, 1)
    assert.equal(evidence.verifiedFacts.length, receipt.verifiedFacts.length)
    assert.deepEqual(evidence.sources, sources)
    for (const fact of evidence.verifiedFacts) assert.deepEqual(fact.sources, sources)
  }
})

test('disagreeing status, snapshot digest or measurement cannot be discarded as invalid duplicates', () => {
  for (const change of [r => { r.success = false }, r => { r.assetSnapshotDigest = 'b'.repeat(64) },
    r => { r.status = 'FAILED' }, r => { r.generation++ }, r => { r.verifiedFacts[0].value++ }, r => { r.verifiedFacts[0].readbackHash = digest }]) {
    const other = structuredClone(receipt)
    change(other)
    assert.throws(() => extractVerifiedFacts({ content: [text(receipt)], value: { receipt: other } }, context),
      { code: 'CONFLICTING_VERIFIED_FACTS' })
  }
})

test('unrecognized, cross-call, incomplete and forged evidence yields no facts', () => {
  for (const value of [{ success: true }, { verifiedFacts: receipt.verifiedFacts }, { ...receipt, callId: 'foreign' },
    { ...receipt, generation: 3 }, { ...receipt, deliveryCard: 'forged' }]) {
    const evidence = extractVerifiedFacts({ content: [{ type: 'text', text: 'success' }], value }, context)
    assert.equal(evidence.verified, false)
    assert.ok(evidence.diagnostic)
    assert.deepEqual(evidence.verifiedFacts, [])
    assert.deepEqual(evidence.artifacts, [])
  }
})

test('schema checks bind the source and findings without claiming a published file', () => {
  const workbench = { tool: 'dataset.schema_validate', plugin: 'gis-schema-clean', sessionId: 'session', callId: 'call' }
  const native = { success: true, tool: workbench.tool, sessionId: 'session', callId: 'call',
    schemaVersion: 1, pluginVersion: '0.2.2-rc.1', toolVersion: '0.2.2-rc.1',
    source: { path: 'basins.gpkg', layer: 'basins', sha256: digest },
    schemaReport: { checkedFeatures: 5 }, validationStatus: 'passed' }
  const verifiedFacts = nativeFacts(native, workbench)
  assert.deepEqual(verifiedFacts?.map(fact => fact.value), [5, true])
  const card = { ...native, workbench, receiptVersion: 'gis.receipt.v2', verifiedFacts, deliveryCard: renderVerifiedFacts(verifiedFacts) }
  const ctx = { ...context, toolName: workbench.tool }
  const evidence = extractVerifiedFacts({ content: [text(card)], value: native }, ctx)
  assert.equal(evidence.verified, true)
  assert.deepEqual(evidence.artifacts, [])
  assert.equal(nativeFacts({ ...native, validationStatus: 'failed' }, workbench)[1].value, false)
  for (const change of [{ source: {} }, { validationStatus: 'unknown' }, { schemaReport: {} }, { callId: 'other' },
    { output: { path: 'fake.gpkg', sha256: digest } }]) {
    assert.equal(nativeFacts({ ...native, ...change }, workbench), undefined)
  }
})

test('buffer receipts bind reopened features and area to the published GeoPackage', () => {
  const workbench = { tool: 'vector.buffer', plugin: 'gis-vector-geometry', sessionId: 'session', callId: 'call' }
  const output = { path: 'buffer.gpkg', count: 5, sha256: 'b'.repeat(64) }
  const native = { ...workbench, success: true, schemaVersion: 1, pluginVersion: '0.2.2-rc.1', toolVersion: '0.2.2-rc.1',
    input: { path: 'basins.gpkg', sha256: digest }, output, report: { areaM2: 125.5 },
    qc: { readbackPassed: true, operationPassed: true, validGeometry: true, featureCountMatches: true, fieldSchemaMatches: true } }
  const verifiedFacts = nativeFacts(native, workbench)
  assert.deepEqual(verifiedFacts?.map(fact => fact.value), [5, 125.5])
  const card = { ...native, workbench, receiptVersion: 'gis.receipt.v2', verifiedFacts, deliveryCard: renderVerifiedFacts(verifiedFacts) }
  const ctx = { ...context, toolName: workbench.tool }
  const evidence = extractVerifiedFacts({ content: [text(card)], value: native }, ctx)
  assert.equal(evidence.verified, true)
  assert.deepEqual(evidence.artifacts, [{ path: output.path, sha256: output.sha256 }])
  for (const change of [{ qc: {} }, { qc: { ...native.qc, readbackPassed: false } }, { input: {} },
    { output: { ...output, sha256: '' } }, { pluginVersion: 'other' }, { report: {} }]) {
    assert.equal(nativeFacts({ ...native, ...change }, workbench), undefined)
  }
})

test('workbench-only receipt binds native output, CRS and QC to the invocation', () => {
  const workbench = { tool: 'vector.reproject', plugin: 'gis-coordinate', sessionId: 'session', callId: 'call' }
  const output = { path: 'area.gpkg', sha256: digest, layer: 'reproject', crs: 'EPSG:26918' }
  const native = { success: true, ...workbench, output, qc: { featureCount: 12 } }
  const verifiedFacts = nativeFacts(native, workbench)
  const card = { ...native, workbench, receiptVersion: 'gis.receipt.v2', verifiedFacts, deliveryCard: renderVerifiedFacts(verifiedFacts) }
  const ctx = { ...context, toolName: workbench.tool }
  const evidence = extractVerifiedFacts({ content: [text(card)], value: native }, ctx)
  assert.deepEqual(evidence.artifacts, [output])
  assert.equal(evidence.verifiedFacts[0].value, 12)
  assert.deepEqual(evidence.sources, ['content'])
  assert.throws(() => extractVerifiedFacts({ content: [text(card)], value: { ...native, output: { ...output, sha256: 'c'.repeat(64) } } }, ctx),
    { code: 'CONFLICTING_VERIFIED_FACTS' })
})

test('reprojection receipt binds its published file when the rendered operation omits database metadata', () => {
  const workbench = { tool: 'vector.reproject', plugin: 'gis-coordinate', sessionId: 'session', callId: 'call' }
  const output = { path: '/workspace/area.gpkg', sha256: digest, layer: 'reproject', crs: 'EPSG:32654' }
  const operation = { databaseIdentity: `sha256:${digest}`, pipeline: '+proj=utm +zone=54' }
  const rendered = { success: true, ...workbench, output, qc: { featureCount: 3 }, engine: { operation } }
  const verifiedFacts = nativeFacts(rendered, workbench)
  const card = { ...rendered, workbench, receiptVersion: 'gis.receipt.v2', verifiedFacts, deliveryCard: renderVerifiedFacts(verifiedFacts) }
  const engine = { operation: { ...operation, databaseMetadata: { 'PROJ.VERSION': '9.6.2' } } }
  const value = { ...rendered, engine }
  const ctx = { ...context, toolName: workbench.tool,
    reprojectOutput: { absolutePath: output.path, relativePath: 'area.gpkg' } }
  const evidence = extractVerifiedFacts({ content: [text(card)], value }, ctx)
  assert.equal(evidence.verified, true)
  assert.deepEqual(evidence.artifacts, [{ ...output, path: 'area.gpkg' }])
  assert.throws(() => extractVerifiedFacts({ content: [text(card)], value: { ...value,
    engine: { operation: { ...engine.operation, databaseIdentity: `sha256:${'b'.repeat(64)}` } } } }, ctx),
  { code: 'CONFLICTING_VERIFIED_FACTS' })
  assert.throws(() => extractVerifiedFacts({ content: [text({ ...card,
    engine: { operation: { ...operation, databaseMetadata: { 'PROJ.VERSION': '9.6.3' } } } })], value }, ctx),
  { code: 'CONFLICTING_VERIFIED_FACTS' })
  const unapproved = { ...ctx, reprojectOutput: { absolutePath: '/workspace/other.gpkg', relativePath: 'other.gpkg' } }
  assert.equal(extractVerifiedFacts({ content: [text(card)], value }, unapproved).verified, false)
})

function request(tool = toolName, params = { verify: true }, assetSnapshotDigest = 'none') {
  const compiled = compileGisWorkflowV2({
    schemaVersion: 'gis-workflow.v2', workflowId: 'check-assets', name: 'Inventory', revision: 2, assetSnapshotDigest,
    budget: { maxWallClockSec: 20, maxCpuThreads: 2, maxRamMiB: 128, allowGpu: false, maxNodes: 1, maxFanOutItems: 1 },
    nodes: [{ kind: 'tool', nodeId: 'inventory', toolName: tool, params }], edges: [],
  }, { lookupToolContract: name => ({ ...lookupWorkflowToolContract(toolName), toolName: name }) })
  return { compiled, nodeId: 'inventory', runId: 'first' }
}

async function host(t, { policy = true, readiness = 'ready', mode = 'workspace-write', outside = false } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'workflow-execution-'))
  const workspaceRoot = join(home, 'work')
  const importRoot = join(home, 'imports')
  const dir = join(home, 'profiles', 'local')
  const ctx = new Context()
  let handle
  t.after(async () => {
    await handle?.dispose()
    await ctx.fiber.dispose()
    async function unseal(path) {
      await chmod(path, 0o700)
      for (const item of await readdir(path, { withFileTypes: true })) {
        if (item.isDirectory()) await unseal(join(path, item.name))
      }
    }
    await unseal(home)
    await rm(home, { recursive: true })
  })
  await mkdir(workspaceRoot)
  await mkdir(importRoot)
  initProfile(dir, [])
  ctx.baseUrl = pathToFileURL(process.cwd() + '/').href
  ctx.provide('profileContext', { name: 'local', dir, home, cwd: workspaceRoot, startedBundles: [], overlays: [],
    patchPath: join(dir, 'cordis.patch.yml') })
  await ctx.plugin(Loader)
  Object.assign(ctx.loader.builtins, { include: Include, Session, Projections, Prompt, Tools, Native, Llm, AgentRegistry,
    AgentLoop, SandboxPolicy, Planning, PluginManager })
  const config = ['Session', 'Projections', 'Prompt', 'Tools', 'Native', 'Llm', 'AgentRegistry', 'AgentLoop', 'PluginManager', 'Planning']
    .map(id => ({ id, name: 'cordis:' + id }))
  config.push({ id: 'sandbox', name: 'cordis:SandboxPolicy', config: { mode, workspaceRoot } },
    { id: 'activation', name: new URL('../../plugin-activation/src/index.ts', import.meta.url).href,
      config: { schemaVersion: 1, revision: 'local', entries: [{ id: plugin, binding: null, requires: [], optional: [], readiness }] } },
    { id: plugin, name: new URL('../../asset-registry/src/index.ts', import.meta.url).href,
      config: { root: join(home, 'registry'), importRoot } })
  if (policy) config.push({ id: 'workbench', name: new URL('../../../preset/gis-workbench-policy/src/index.ts', import.meta.url).href,
    config: { workspaceRoot } })
  const path = join(dir, 'cordis.yml')
  await writeFile(path, JSON.stringify(config))
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(path).href } })
  await ctx.loader.await()
  handle = await ctx.agents.create({ sessionId: 'session', meta: { cwd: outside ? home : workspaceRoot },
    agentOptions: { provider: 'fixture', model: 'offline' } })
  const { agent } = handle
  const logs = () => ctx.logger.buffer.filter(entry => entry.name === 'gis.workflow.node').map(entry => entry.args[0])
  const run = (node = request(), signal = new AbortController().signal) =>
    ctx.gisAgentPlanning.executeWorkflowNode(agent, node, signal)
  return { ctx, agent, run, logs, workspaceRoot, home }
}

test('live Agent admits the asset registry and records both projections without a model turn', async t => {
  const { ctx, agent, run, logs } = await host(t)
  const gate = ctx.gisPluginActivation.gateSessionTool(agent, toolName)
  await assert.rejects(run(), { code: 'UNADMITTED_PLUGIN' })
  assert.ok(gate.confirm(new AbortController().signal))
  const inventory = await ctx.gisAssetRegistry.list(true)
  const node = request(toolName, { verify: true }, inventory.assetSnapshotDigest)
  let execution
  ctx.on('tools/result', exec => { execution = exec })
  const result = await run(node)
  assert.equal(result.verified, true)
  assert.deepEqual(result.sources, ['content', 'value'])
  assert.equal(result.verifiedFacts.find(f => f.name === 'integrityVerified').value, true)
  assert.equal(result.value.callId, result.callId)
  assert.equal(execution.agent, agent)
  assert.equal(execution.toolSet.gisWorkflow.assetSnapshotDigest, inventory.assetSnapshotDigest)
  assert.equal(execution.toolSet.gisWorkflow.resourceClass, 'standard')
  assert.deepEqual(execution.toolSet.gisWorkflow.budget, node.compiled.workflow.budget)
  assert.equal(execution.toolSet.view(agent).size, 0)
  assert.equal(agent.session.snapshotEvents().some(e => e.type === 'turn/start' || e.type === 'tool/call'), false)
  const logged = logs().at(-1)
  assert.equal(logged.status, 'SUCCEEDED')
  assert.equal(logged.toolName, toolName)
  assert.equal(logged.nodeId, node.nodeId)
  assert.equal(logged.runId, node.runId)
  assert.equal(logged.workflowId, node.compiled.workflow.workflowId)
  assert.equal(logged.revision, 2)
  assert.equal(logged.nodeFingerprint, node.compiled.nodePlans[0].nodeFingerprint)
  assert.equal(logged.assetSnapshotDigest, inventory.assetSnapshotDigest)
  assert.ok(logged.durationMs >= 0)
  assert.deepEqual(logged.receiptDigests, result.receiptDigests)
  assert.deepEqual(logged.verifiedFacts, result.verifiedFacts)
  assert.ok(!('value' in logged || 'arguments' in logged))
  gate.revoke()
  await assert.rejects(run(), { code: 'UNADMITTED_PLUGIN' })
  gate.restore()
})

test('maintenance and an interactive wake each exclude overlapping work', async t => {
  const { agent, run } = await host(t)
  const release = Promise.withResolvers()
  const occupied = agent.runMaintenance(() => release.promise)
  try { await assert.rejects(run(), { code: 'SESSION_BUSY' }) }
  finally { release.resolve() }
  await occupied
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'busy' }], source: { kind: 'user' } }))
  assert.equal(agent.status, 'running')
  await assert.rejects(run(), { code: 'SESSION_BUSY' })
  agent.cancel({ kind: 'user' })
  await agent.whenIdle()
})

test('activation, contract, cancellation and unexpected port bindings stop before dispatch', async t => {
  const { ctx, run, logs } = await host(t, { readiness: 'unavailable' })
  let calls = 0
  ctx.on('tools/pre-execute', (_exec, next) => { calls++; return next() })
  await assert.rejects(run(), { code: 'ACTIVATION_DENIED' })
  await assert.rejects(run(request('shell', { token: 'never-record-this' })), { code: 'UNDECLARED_WORKFLOW_CONTRACT' })
  const absent = structuredClone(request())
  delete absent.compiled.nodePlans[0].workflowContract
  await assert.rejects(run(absent), { code: 'UNDECLARED_WORKFLOW_CONTRACT' })
  const tampered = structuredClone(request())
  tampered.compiled.nodePlans[0].workflowContract.authScope = 'none'
  await assert.rejects(run(tampered), { code: 'INVALID_WORKFLOW_CONTRACT' })
  await assert.rejects(run({ ...request(), bindings: { verify: false } }), { code: 'INVALID_BINDINGS' })
  await assert.rejects(run(request(), AbortSignal.abort()), { code: 'CANCELLED' })
  assert.equal(calls, 0)
  assert.ok(!JSON.stringify(logs()).includes('never-record-this'))
})

for (const [name, options] of [['unmounted policy', { policy: false }], ['foreign workspace', { outside: true }],
  ['write in read-only mode', { mode: 'read-only' }], ['workspace traversal', {}]]) {
  test(name + ' prevents tool execution', async t => {
    const { ctx, run, logs, home, workspaceRoot } = await host(t, options)
    let calls = 0
    const observe = ctx.gisAssetRegistry
    for (const key of ['list', 'install']) {
      const original = observe[key].bind(observe)
      observe[key] = (...args) => { calls++; return original(...args) }
    }
    const install = sourceDirectory => request('gis.asset.install', {
      sourceDirectory, packId: 'trial', version: '1', kind: 'recipe', files: ['recipe.json'],
    })
    const node = options.mode ? install('trial') : name === 'workspace traversal' ? install('../trial') : request()
    await assert.rejects(run(node), { code: 'POLICY_DENIED' })
    if (name === 'workspace traversal') {
      await symlink(home, join(workspaceRoot, 'external'))
      await assert.rejects(run(request(toolName, { path: 'external/file' })), { code: 'POLICY_DENIED' })
    }
    assert.equal(calls, 0)
    assert.equal(logs().at(-1).status, 'POLICY_DENIED')
  })
}

test('an unrelated Agent-local shadow cannot take a global tool grant', async t => {
  const { ctx, agent, run } = await host(t)
  let invoked = false
  const dispose = agent.ctx.tools.register({
    ...ctx.tools.get(toolName), execute: async () => { invoked = true },
  })
  try {
    await assert.rejects(run(), { code: 'ACTIVATION_DENIED' })
    assert.equal(invoked, false)
  } finally { dispose() }
})

test('revoking a confirmed admission during pre-execute prevents the body', async t => {
  const { ctx, agent, run } = await host(t)
  const gate = ctx.gisPluginActivation.gateSessionTool(agent, toolName)
  assert.ok(gate.confirm(new AbortController().signal))
  ctx.on('tools/pre-execute', (_exec, next) => { gate.revoke(); return next() })
  await assert.rejects(run(), { code: 'ACTIVATION_DENIED' })
  gate.restore()
})

test('an in-flight workflow owns the Agent until caller cancellation drains', async t => {
  const { ctx, agent, run, logs } = await host(t)
  const controller = new AbortController()
  const observed = Promise.withResolvers()
  const release = Promise.withResolvers()
  ctx.on('tools/execute', async (exec, next) => {
    observed.resolve(exec)
    await release.promise
    return next()
  })
  const pending = run(request(), controller.signal)
  const exec = await observed.promise
  try {
    controller.abort()
    assert.equal(exec.signal.aborted, true)
    await assert.rejects(run(), { code: 'SESSION_BUSY' })
  } finally { release.resolve() }
  await assert.rejects(pending, { code: 'CANCELLED' })
  await agent.whenIdle()
  assert.equal(logs().at(-1).status, 'CANCELLED')
})

test('snapshot drift and conflicting projections never produce a verified completion log', async t => {
  const { ctx, run, logs } = await host(t)
  const unverified = await run(request(toolName, { verify: true }, digest))
  assert.equal(unverified.verified, false)
  assert.equal(logs().at(-1).status, 'UNVERIFIED')
  ctx.on('tools/post-execute', async (_exec, result, next) => {
    const decision = await next()
    return { ...decision, content: [text({ ...result.value, generation: 999 })] }
  })
  await assert.rejects(run(), { code: 'CONFLICTING_VERIFIED_FACTS' })
  assert.equal(logs().at(-1).status, 'CONFLICTING_VERIFIED_FACTS')
  assert.deepEqual(logs().at(-1).verifiedFacts, [])
})

test('workflow asset receipts bind the approved pre-state and both projections of the committed state', () => {
  for (const tool of ['gis.asset.activate', 'gis.asset.rollback']) {
    const pin = 'b'.repeat(64)
    const identity = { ...context, toolName: tool, assetSnapshotDigest: pin }
    const fields = { success: true, plugin, pluginVersion: '0.2.2-rc.1', tool, callId: context.callId,
      sessionId: context.sessionId, generation: 2, activePackCount: 1, assetSnapshotDigest: digest,
      ...(tool === 'gis.asset.activate' && { packId: 'example' }) }
    const valid = emitReceiptV2({ ...fields, beforeSnapshotDigest: pin, afterSnapshotDigest: digest })
    const read = (content, value) => extractVerifiedFacts({ content: JSON.stringify(content), value }, identity)
    assert.equal(read(valid, valid).verified, true)
    assert.equal(read(valid, undefined).verified, false)
    const missing = emitReceiptV2(fields)
    assert.equal(read(missing, missing).verified, false)
    const drift = emitReceiptV2({ ...fields, beforeSnapshotDigest: digest, afterSnapshotDigest: digest })
    assert.equal(read(drift, drift).verified, false)
    assert.throws(() => read(valid, { ...valid, afterSnapshotDigest: pin }), { code: 'CONFLICTING_VERIFIED_FACTS' })
  }
})

test('live asset tools reject post-approval changes and return bound mutation receipts', async t => {
  const { ctx, run, agent, home } = await host(t)
  const service = ctx.gisAssetRegistry
  const initial = (await service.list(true)).assetSnapshotDigest
  const sourceDirectory = join(home, 'imports', 'symbols')
  await mkdir(sourceDirectory)
  await writeFile(join(sourceDirectory, 'a.txt'), 'one')
  const pack = await service.registry.installPack({ packId: 'symbols', version: '1.0', sourceDirectory,
    kind: 'symbol-pack', files: ['a.txt'] })
  const activate = request('gis.asset.activate', { packId: 'symbols', selector: pack.packDigest }, initial)
  const rollback = request('gis.asset.rollback', { targetGeneration: 0 }, initial)
  assert.ok(ctx.gisPluginActivation.gateSessionTool(agent, 'gis.asset.activate').confirm(new AbortController().signal))
  const active = await run(activate)
  assert.equal(active.verified, true)
  assert.equal(active.value.beforeSnapshotDigest, initial)
  assert.equal(active.value.afterSnapshotDigest, active.value.assetSnapshotDigest)
  await assert.rejects(run(activate), { code: 'ASSET_SNAPSHOT_DRIFT' })
  await assert.rejects(run(rollback), { code: 'ASSET_SNAPSHOT_DRIFT' })
  const pinned = request('gis.asset.rollback', { targetGeneration: 0 }, active.value.afterSnapshotDigest)
  const tampered = structuredClone(pinned)
  delete tampered.compiled.workflow.nodes[0].params.targetGeneration
  await assert.rejects(run(tampered), { code: 'INVALID_NODE' })
  const restored = await run(pinned)
  assert.equal(restored.verified, true)
  assert.equal(restored.value.afterSnapshotDigest, initial)
  await service.registry.uninstallPack('symbols', pack.packDigest)
  await writeFile(join(sourceDirectory, 'a.txt'), 'replacement')
  const replacement = await service.registry.installPack({ packId: 'symbols', version: '1.0', sourceDirectory,
    kind: 'symbol-pack', files: ['a.txt'] })
  assert.notEqual(replacement.packDigest, pack.packDigest)
  await assert.rejects(service.registry.activatePack('symbols', '1.0', initial), { code: 'INVALID_PACK' })
  await assert.rejects(run(activate), { code: 'TOOL_FAILED' })
  assert.equal((await service.list(true)).assetSnapshotDigest, initial)
  const approved = await run(request('gis.asset.activate', { packId: 'symbols', selector: replacement.packDigest }, initial))
  assert.equal(approved.verified, true)
  assert.notEqual(approved.value.afterSnapshotDigest, active.value.afterSnapshotDigest)
})

test('binds a nested native v2 card to both workflow result projections', async () => {
  const { receiptEvidence } = await import('../../3d-analysis/src/v8.ts')
  const context = { toolName: 'three_d.analyze', sessionId: 'session', callId: 'call' }
  const row = {
    ok: true, operation: 'distance_3d', session_id: context.sessionId, call_id: context.callId,
    output_artifact_ref: 'runs/distance', qc: { structural: 'PASS', numerical: 'PASS' },
    result: { distance_m: 5 }, displacement: { horizontal_m: 3, delta_z_m: -4 },
    evidence: receiptEvidence('runs/distance/result.json', Buffer.from('distance'), [
      ['distanceM', 5, 'm', 'Three-dimensional point distance', 'distance_m'],
      ['horizontalM', 3, 'm', 'Horizontal point distance', 'horizontal_m'],
      ['verticalDeltaM', -4, 'm', 'Right point height minus left point height', 'delta_z_m'],
    ]),
  }
  const verified = extractVerifiedFacts({ content: [text(row)], value: row }, context)
  assert.equal(verified.verified, true)
  assert.deepEqual(verified.sources, ['content', 'value'])
  assert.equal(verified.artifacts[0].path, 'runs/distance/result.json')
  assert.equal(extractVerifiedFacts({ value: row }, { ...context, callId: 'other' }).verified, false)
  assert.equal(extractVerifiedFacts({ value: { ...row, result: { distance_m: 1 } } }, context).verified, false)
})
