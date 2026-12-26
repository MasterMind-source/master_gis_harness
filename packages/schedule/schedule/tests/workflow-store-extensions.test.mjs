/** Approval and Host restart over persisted, digest-bound extension workflow steps. */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { runWorkflowNode } from '../../../gis/agent-planning/src/workflow-execution.ts'
import {
  extensionFixture, extensionReceipt, extensionWorkflow, inspectingDispatch,
} from '../../../gis/agent-planning/tests/fixtures/workflow-extensions.mjs'
import { GisWorkflowRunner } from '../src/workflow-runner.ts'

const operator = 'gis_extension_run_operator'
const codec = 'gis_format_decode'
const draft = extensionWorkflow(operator, { capability_tag: 'measure', params: { scale: 1 } }, 'a-operator')
const deployment = { packRevision: 'a'.repeat(64), bundleVersion: '15.0.0', releaseDigest: 'b'.repeat(64) }

function setup(t) {
  const root = mkdtempSync(join(import.meta.dirname, '.workflow-extensions-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { ...extensionFixture(root), root, path: join(root, 'workflow.sqlite') }
}

function review(runner, id) {
  const { run, fence } = runner.getRunSnapshot(id)
  const { graphDigest, paramsDigest, assetSnapshotDigest, budgetDigest } = run
  return { graphDigest, paramsDigest, assetSnapshotDigest, budgetDigest, ...fence, approvedBy: 'reviewer' }
}

test('stored pins survive a Host restart and remain exportable after extension removal', async (t) => {
  const { install, activate, extensions, path } = setup(t)
  const first = install()
  const decoder = install({ kind: 'codec', extension_id: 'decoder', capability_tags: ['custom'] })
  activate(first, decoder)
  const workflow = structuredClone(draft)
  workflow.nodes.push({
    kind: 'tool', nodeId: 'b-codec', toolName: codec,
    params: { input_path: 'sample.custom', format: 'custom', codec_extension_id: 'decoder', params: { scale: 2 } },
  })
  const calls = []
  const { ctx, agent } = inspectingDispatch((call, invocation) => {
    calls.push([call.name, JSON.parse(call.arguments)])
    const selected = call.name === operator ? first : decoder
    assert.deepEqual(invocation.extensionBinding, selected.binding)
    return extensionReceipt(selected.binding)
  })
  const readDeployment = () => deployment
  let runner = new GisWorkflowRunner(path, agent, (owner, request, signal) => {
    runner.pauseRun(request.runId, runner.getRunSnapshot(request.runId).fence)
    return runWorkflowNode(ctx, owner, request, signal, extensions)
  }, extensions, undefined, readDeployment)
  let id
  let fence
  try {
    id = runner.createRun(workflow)
    const snapshot = runner.getRunSnapshot(id)
    assert.deepEqual(snapshot.run.workflow.nodes.map(node => node.extensionBinding), [first.binding, decoder.binding])
    runner.approveRun(id, review(runner, id))
    fence = runner.acquireLease(id, 'first Host', snapshot.fence)
    const paused = await runner.startRun(id, fence)
    assert.equal(paused.run.state, 'paused')
    assert.deepEqual(paused.nodes.map(node => node.state), ['completed', 'pending'])
  } finally {
    runner.close()
  }
  runner = new GisWorkflowRunner(path, agent,
    (owner, request, signal) => runWorkflowNode(ctx, owner, request, signal, extensions), extensions, undefined, readDeployment)
  try {
    const finished = await runner.resumeRun(id, runner.acquireLease(id, 'second Host', fence))
    assert.equal(finished.run.state, 'completed')
    assert.deepEqual(calls.map(([name]) => name), [operator, codec])
    activate(install({ version: '2' }), install({ kind: 'codec', extension_id: 'decoder', version: '2' }))
    rmSync(extensions.storeRoot, { recursive: true })
    const { receipts } = runner.exportRunReceipts(id)
    assert.deepEqual(receipts.map(step => step.metadata.extensionSnapshot), [first.binding, decoder.binding])
    assert.ok(receipts.every(step => step.metadata.producerReceiptDigests.length === 1))
    assert.deepEqual(calls.map(([, args]) => [args.extension_id ?? args.codec_extension_id,
      args.snapshot_id, args.expected_manifest_sha256]), [first, decoder].map(({ binding }) =>
      [binding.extension_id, binding.snapshot_id, binding.manifest_sha256]))
  } finally {
    runner.close()
  }
})

function replaceBinding(runner, id, binding) {
  const { workflow } = runner.getRunSnapshot(id).run
  const node = workflow.nodes[0]
  node.extensionBinding = binding
  node.params.snapshot_id = binding.snapshot_id
  node.params.expected_manifest_sha256 = binding.manifest_sha256
  runner.db.prepare('UPDATE workflow_runs SET workflow_json=? WHERE run_id=?').run(JSON.stringify(workflow), id)
}

const mutations = [
  ['unsigned snapshot', 'EXTENSION_SNAPSHOT_INVALID', ({ first }) => rmSync(join(first.path, 'signature.json'), { force: true })],
  ['invalid signature', 'EXTENSION_SIGNATURE_INVALID', ({ first }) => {
    const file = join(first.path, 'signature.json')
    const envelope = JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, JSON.stringify({ ...envelope, signature: '0'.repeat(128) }))
  }],
  ['tampered payload', 'EXTENSION_SNAPSHOT_INVALID', ({ first }) => writeFileSync(join(first.path, 'payload/run.py'), '# changed\n')],
  ['wrong kind', 'EXTENSION_WRONG_KIND', ({ runner, id, install }) => replaceBinding(runner, id, install({ kind: 'codec' }).binding)],
  ['manifest mismatch', 'EXTENSION_MANIFEST_MISMATCH', ({ runner, id, first }) => replaceBinding(runner, id,
    { ...first.binding, manifest_sha256: '0'.repeat(64) })],
  ['missing snapshot', 'EXTENSION_SNAPSHOT_INVALID', ({ runner, id, first }) => replaceBinding(runner, id,
    { ...first.binding, snapshot_id: '0'.repeat(64) })],
  ['signed replacement', 'APPROVAL_DIGEST_MISMATCH', ({ runner, id, install }) => replaceBinding(runner, id, install({ version: '2' }).binding)],
  ['removed pins', 'EXTENSION_MANIFEST_MISMATCH', ({ runner, id }) =>
    runner.db.prepare('UPDATE workflow_runs SET workflow_json=? WHERE run_id=?').run(JSON.stringify(draft), id)],
]

for (const [name, approvalCode, corrupt] of mutations) {
  test('approval and resume refuse ' + name, async (t) => {
    const { install, activate, path, extensions } = setup(t)
    const first = install()
    activate(first)
    let calls = 0
    const runner = new GisWorkflowRunner(path, {}, async () => { calls++ }, extensions)
    t.after(() => runner.close())
    const unapproved = runner.createRun(draft)
    const approved = runner.createRun(draft)
    const proposed = review(runner, unapproved)
    const accepted = review(runner, approved)
    runner.approveRun(approved, accepted)
    const fence = runner.acquireLease(approved, 'owner', accepted)
    corrupt({ runner, id: unapproved, first, install })
    corrupt({ runner, id: approved, first, install })
    assert.throws(() => runner.approveRun(unapproved, proposed), { code: approvalCode })
    assert.equal(runner.getRunSnapshot(unapproved).run.approvalId, null)
    await assert.rejects(runner.resumeRun(approved, fence), { code: 'APPROVAL_DIGEST_MISMATCH' })
    const failed = runner.getRunSnapshot(approved)
    assert.equal(failed.run.state, 'failed')
    assert.equal(failed.run.approvalId, null)
    assert.equal(failed.nodes[0].attempt, 0)
    assert.equal(calls, 0)
  })
}

for (const [field, value] of [
  ['packRevision', 'c'.repeat(64)],
  ['bundleVersion', '15.0.1'],
  ['releaseDigest', 'd'.repeat(64)],
  ['legacy', 'ca64d700-a610-4617-89da-e850d184e1a3'],
]) {
  test(`node admission rejects ${field} drift after the durable claim`, async t => {
    const { install, activate, extensions, path } = setup(t)
    activate(install())
    let identity = deployment
    const { ctx, agent } = inspectingDispatch(() => assert.fail('Unexpected tool body'))
    const runner = new GisWorkflowRunner(path, agent,
      (owner, request, signal) => runWorkflowNode(ctx, owner, request, signal, extensions),
      extensions, undefined, () => identity)
    t.after(() => runner.close())
    const id = runner.createRun(draft)
    const accepted = review(runner, id)
    runner.approveRun(id, accepted)
    const fence = runner.acquireLease(id, 'owner', accepted)
    const execute = ctx.tools.execute
    let admissionPasses = 0
    ctx.tools.execute = async (request) => {
      admissionPasses++
      assert.equal(runner.getRunSnapshot(id).nodes[0].state, 'running')
      if (field === 'legacy') {
        runner.db.prepare('UPDATE workflow_runs SET approval_id=? WHERE run_id=?').run(value, id)
      } else {
        identity = { ...identity, [field]: value }
      }
      return execute(request)
    }
    await assert.rejects(runner.startRun(id, fence), { code: 'APPROVAL_DIGEST_MISMATCH' })
    assert.equal(admissionPasses, 1)
    const failed = runner.getRunSnapshot(id)
    assert.equal(failed.run.state, 'failed')
    assert.equal(failed.run.approvalId, null)
    assert.equal(failed.nodes[0].verified, false)
    assert.equal(failed.artifacts.length, 0)
  })
}

test('a pending publication stays recoverable after restoring the frozen snapshot', (t) => {
  const { install, activate, path, extensions, root } = setup(t)
  const first = install()
  activate(first)
  let identity = deployment
  const runner = new GisWorkflowRunner(path, {}, async () => assert.fail('Unexpected dispatch'), extensions, undefined, () => identity)
  t.after(() => runner.close())
  const id = runner.createRun(draft)
  const accepted = review(runner, id)
  runner.approveRun(id, accepted)
  const fence = runner.acquireLease(id, 'owner', accepted)
  const stagedPath = join(root, 'stage')
  const targetPath = join(root, 'output')
  writeFileSync(stagedPath, 'result')
  const artifact = runner.recordPublicationIntent(id, { ...fence, nodeId: 'a-operator', stagedPath, targetPath })
  runner.db.prepare("UPDATE workflow_nodes SET state='running' WHERE run_id=?").run(id)
  const beforeRecovery = runner.getRunSnapshot(id)
  identity = { ...deployment, releaseDigest: 'e'.repeat(64) }
  assert.throws(() => runner.acquireLease(id, 'changed deployment', fence), { code: 'APPROVAL_DIGEST_MISMATCH' })
  assert.throws(() => runner.reconcilePublicationIntents(id, fence), { code: 'APPROVAL_DIGEST_MISMATCH' })
  assert.deepEqual(runner.getRunSnapshot(id), beforeRecovery)
  assert.equal(existsSync(targetPath), false)
  identity = deployment
  const payload = join(first.path, 'payload/run.py')
  const original = readFileSync(payload)
  writeFileSync(payload, '# changed\n')
  assert.throws(() => runner.reconcilePublicationIntents(id, fence), { code: 'APPROVAL_DIGEST_MISMATCH' })
  assert.equal(existsSync(targetPath), false)
  assert.equal(runner.getRunSnapshot(id).run.publicationIntent.artifactId, artifact)
  writeFileSync(payload, original)
  assert.equal(runner.reconcilePublicationIntents(id, fence), 'published')
  assert.equal(runner.getRunSnapshot(id).run.error.code, 'UNVERIFIED_RESULT')
  assert.equal(readFileSync(targetPath, 'utf8'), 'result')
})
