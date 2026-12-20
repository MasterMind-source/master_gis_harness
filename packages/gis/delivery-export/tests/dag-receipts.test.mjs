/** DAG evidence consumers share the scheduler's receipt verifier and require measured delivery bytes. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { extractDagStepFacts } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { projectDagReceipts } from '@deepseek-ai/dsh-gis-provenance-evidence'
import { verifyStepReceipt } from '@deepseek-ai/dsh-schedule'
import { verifyDagDelivery, verifyDagRunDelivery } from '../src/index.ts'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const signal = new AbortController().signal
const graph = sha('workflow graph')
const oldGraph = sha('previous graph')
const file = { path: 'chart.svg', sha256: sha('actual bytes'), sizeBytes: null, publicationState: 'reported' }
const metadata = {
  nodeFingerprint: sha('plan'), leaseGeneration: 2, callId: 'call', producerReceiptDigests: [sha('producer receipt')],
  outputsDigest: sha('outputs'), verifiedFactsDigest: sha('facts'), assetSnapshotDigests: [sha('assets')],
  extensionSnapshot: {
    extension_id: 'chart-example', kind: 'operator', snapshot_id: sha('snapshot'),
    manifest_sha256: sha('manifest'), image_profile: 'sci',
  },
  imageDigest: 'sha256:' + sha('image'), randomSeed: 0,
}

function seal({ receiptDigest: _previous, ...step }) {
  const canonical = JSON.stringify(step, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value)
  return { ...step, receiptDigest: sha(canonical) }
}

function step(executionSeq, fields = {}) {
  return seal({
    runId: 'run', stepId: 'step-' + executionSeq, itemKey: '', revision: 2, executionSeq, attempt: 1,
    toolName: null, stepStatus: 'completed', inputDigest: sha('inputs'), paramsDigest: sha('params'), dagDigest: graph,
    upstreamReceiptDigests: [], outputArtifacts: [], metadata,
    ...fields,
  })
}

function fixture() {
  const parent = step(1, { revision: 1, dagDigest: oldGraph })
  const child = step(3, {
    itemKey: 'row-1', toolName: 'map.statistics.chart', upstreamReceiptDigests: [parent.receiptDigest], outputArtifacts: [file],
  })
  return { runId: 'run', workflowId: 'research', revision: 2, state: 'completed', dagDigest: graph, receipts: [parent, child] }
}

test('extracts and projects scheduler-backed facts, parents and reproducibility metadata', () => {
  const bundle = fixture()
  const { steps } = extractDagStepFacts(bundle, verifyStepReceipt, signal)
  assert.equal(steps[0].receipt.revision, 1)
  assert.equal(steps[1].facts.find(fact => fact.name === 'outputArtifactCount').value, 1)
  assert.ok(steps[1].facts.every(fact => fact.readbackHash === bundle.receipts[1].receiptDigest))
  const view = projectDagReceipts(bundle, verifyStepReceipt, signal)
  const [upstream, chart] = view.nodes
  assert.deepEqual(chart.receipt.upstreamReceiptDigests, [upstream.receipt.receiptDigest])
  assert.deepEqual(chart.receipt.metadata, metadata)
  assert.deepEqual(chart.receipt.outputArtifacts, [file])
  assert.equal(chart.source.itemKey, 'row-1')
  assert.equal(chart.independentQc, 'NOT_VERIFIED')
  bundle.receipts[1].metadata = { ...metadata, randomSeed: 42 }
  assert.equal(chart.receipt.metadata.randomSeed, 0)
})

test('rejects tampered, missing, reordered, cross-run and non-completed evidence before any file read', async () => {
  const original = fixture()
  const [parent, child] = original.receipts
  const refusalCases = [
    ['DAG_RECEIPT_INVALID', { receipts: [parent, { ...child, metadata: { ...metadata, randomSeed: 9 } }] }],
    ['DAG_RECEIPT_INVALID', { receipts: [parent, { ...child, outputArtifacts: [{ ...file, sha256: sha('forged') }] }] }],
    ['DAG_RECEIPT_INVALID', { receipts: [parent, seal({ ...child, runId: 'another-run' })] }],
    ['DAG_RECEIPT_INVALID', { receipts: [parent, seal({ ...child, dagDigest: oldGraph })] }],
    ['DAG_RECEIPT_INVALID', { receipts: [parent, seal({ ...child, stepStatus: 'published' })] }],
    ['DAG_PARENT_CHAIN_INVALID', { receipts: [child] }],
    ['DAG_PARENT_CHAIN_INVALID', { receipts: [child, parent] }],
    ['DAG_PARENT_CHAIN_INVALID', { receipts: [parent,
      seal({ ...child, upstreamReceiptDigests: [parent.receiptDigest, parent.receiptDigest] })] }],
    ['DAG_RUN_INCOMPLETE', { state: 'running' }],
    ['DAG_RUN_INCOMPLETE', { state: 'failed' }],
  ]
  for (const [code, change] of refusalCases) {
    const changed = { ...original, ...change }
    assert.throws(() => extractDagStepFacts(changed, verifyStepReceipt, signal), { code })
    assert.throws(() => projectDagReceipts(changed, verifyStepReceipt, signal), { code })
    await assert.rejects(verifyDagDelivery(changed, verifyStepReceipt, () => assert.fail('unexpected file read'), signal), { code })
  }
  const wrongItem = seal({ ...parent, itemKey: 'row-2' })
  const linked = seal({ ...child, upstreamReceiptDigests: [wrongItem.receiptDigest] })
  assert.throws(() => projectDagReceipts({ ...original, receipts: [wrongItem, linked] }, verifyStepReceipt, signal),
    { code: 'DAG_PARENT_CHAIN_INVALID' })
})

test('compares SHA-256 and size with authorized bytes and rechecks the Host run at publish time', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gis-dag-delivery-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, file.path)
  await writeFile(path, 'actual bytes')
  let bundle = fixture()
  const host = { exportRunReceipts(sessionId, runId) {
    assert.equal(sessionId, 'owner')
    assert.equal(runId, 'run')
    return bundle
  } }
  async function* readArtifact(artifact, producer, signal) {
    assert.equal(artifact.path, file.path)
    assert.equal(producer.stepId, 'step-3')
    const bytes = await readFile(path, { signal })
    yield bytes.subarray(0, 5)
    yield bytes.subarray(5)
  }
  bundle.dagDefinition = { nodes: [{ nodeId: 'step-1', kind: 'input', params: { path: 'initial.tif' }, inputPorts: [] }], edges: [] }
  const checked = await verifyDagRunDelivery(host, 'owner', 'run', verifyStepReceipt, readArtifact, signal)
  assert.deepEqual(checked.artifacts, [{ receiptDigest: bundle.receipts[1].receiptDigest, path: file.path,
    sha256: file.sha256, sizeBytes: 12 }])
  assert.deepEqual(checked.bundle.receipts[1].metadata, metadata)
  assert.equal(checked.bundle.receipts[1].outputArtifacts[0].sizeBytes, null)
  checked.current()
  bundle.dagDefinition.nodes[0].params.path = 'changed.tif'
  assert.equal(checked.bundle.dagDefinition.nodes[0].params.path, 'initial.tif')
  assert.throws(() => checked.current(), { code: 'GIS_DELIVERY_DAG_RUN_CHANGED' })
  bundle.dagDefinition.nodes[0].params.path = 'initial.tif'
  const [parent, child] = bundle.receipts
  bundle = { ...bundle, receipts: [parent, seal({ ...child, outputArtifacts: [{ ...file, sizeBytes: 13 }] })] }
  assert.throws(() => checked.current(), { code: 'GIS_DELIVERY_DAG_RUN_CHANGED' })
  await assert.rejects(verifyDagDelivery(bundle, verifyStepReceipt, readArtifact, signal), { code: 'GIS_DELIVERY_DAG_ARTIFACT_MISMATCH' })
  await writeFile(path, 'forged bytes')
  await assert.rejects(verifyDagDelivery(fixture(), verifyStepReceipt, readArtifact, signal), { code: 'GIS_DELIVERY_DAG_ARTIFACT_MISMATCH' })
})

test('projects and verifies more than 20000 DAG receipts and 16 MiB without a Session store', async () => {
  const receipts = []
  for (let seq = 1; seq <= 20_001; seq++) {
    const previous = receipts.at(-1)
    receipts.push(step(seq, { upstreamReceiptDigests: previous ? [previous.receiptDigest] : [] }))
  }
  const bundle = { ...fixture(), receipts }
  assert.ok(Buffer.byteLength(JSON.stringify(bundle)) > 16 * 2 ** 20)
  const projection = projectDagReceipts(bundle, verifyStepReceipt, signal)
  assert.equal(projection.nodes.length, 20_001)
  assert.equal(projection.nodes.at(-1).receipt.receiptDigest, receipts.at(-1).receiptDigest)
  const delivery = await verifyDagDelivery(bundle, verifyStepReceipt, () => assert.fail('unexpected artifact'), signal)
  assert.equal(delivery.bundle.receipts.length, 20_001)
})
