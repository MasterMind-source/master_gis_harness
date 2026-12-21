import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { planCapabilityGap } from '@deepseek-ai/dsh-gis-agent-planning'
import { extensionFixture, extensionWorkflow } from '../../../gis/agent-planning/tests/fixtures/workflow-extensions.mjs'
import { installProcessing } from '../../../gis/agent-planning/tests/fixtures/workflow-qgis.mjs'
import GisWorkflowDagHost from '../src/workflow-dag-host.ts'

const makeWorkflow = () => extensionWorkflow('gis_extension_run_operator', { capability_tag: 'measure', params: { scale: 1 } })
const missing = planCapabilityGap({ capability: 'measure', status: 'missing' })
const source = 'tile.tif'
const bytes = Buffer.from('source bytes')

async function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'workflow-draft-host-'))
  const databasePath = join(directory, 'workflows.sqlite')
  const fixture = extensionFixture(directory)
  const ctx = new Context()
  const makeAgent = id => ({ id, session: { id, header: { cwd: directory } } })
  const owner = makeAgent('owner')
  const other = makeAgent('other')
  const agents = new Map([[owner.id, owner], [other.id, other]])
  ctx.provide('agents', agents)
  ctx.provide('gisAgentPlanning', { extensions: fixture.extensions })
  t.after(async () => {
    try { await ctx.fiber.dispose() } finally { rmSync(directory, { recursive: true, force: true }) }
  })
  const previous = process.env.GIS_RESOURCE_BROKER_DB
  process.env.GIS_RESOURCE_BROKER_DB = join(directory, 'broker.sqlite')
  try {
    await ctx.plugin(GisWorkflowDagHost, { databasePath })
  } finally {
    if (previous === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
    else process.env.GIS_RESOURCE_BROKER_DB = previous
  }
  const host = ctx.gisWorkflowDag
  return { ...fixture, host, tools: ctx.gisWorkflowDagTools, owner, other, directory, databasePath,
    replaceOwner: () => { const next = makeAgent(owner.id); agents.set(next.id, next); return next } }
}

function backfill({ draftId, draftRevisionDigest, handoffId }, { binding }) {
  return { draftId, draftRevisionDigest, handoffId, snapshotId: binding.snapshot_id, manifestDigest: binding.manifest_sha256 }
}

function batchWorkflow(host, directory) {
  writeFileSync(join(directory, source), bytes)
  const workflow = makeWorkflow()
  const batch = host.draftCsvBatch({ ...workflow, nodes: [
    { nodeId: 'files', kind: 'input', params: { dataType: 'scene[]' } },
    { nodeId: 'each', kind: 'fan_out', params: { dataType: 'scene' } },
  ], edges: [{ edgeId: 'inputs', fromNodeId: 'files', fromPort: 'output', toNodeId: 'each', toPort: 'input' }] }, 'files', {
    keyFields: ['site'],
    sources: { scene: { columns: { site: 'string', file: 'path' }, inputs: { image: 'file' }, csv: `site,file\nNorth,${source}` } },
  }).workflow
  return { ...batch, nodes: [...batch.nodes, ...workflow.nodes] }
}

test('Host validates and prepares the backfilled graph before creating a Session run awaiting fresh approval', async t => {
  const { host, tools, owner, other, install, activate, directory, databasePath } = await setup(t)
  const workflow = batchWorkflow(host, directory)
  const draft = host.saveSessionDraft(owner, workflow)
  const handoff = host.requestDraftCreation(owner, draft, 'extension', missing)
  assert.deepEqual(host.listRuns(owner.id), [])
  const item = install()
  activate(item)
  const request = backfill(handoff, item)
  const { run, nodes } = await host.backfillSessionDraft(owner, request)
  assert.notEqual(run.runId, draft.draftId)
  assert.equal(run.state, 'awaiting_approval')
  assert.equal(run.approvedBy, null)
  assert.equal(run.approvedAt, null)
  assert.ok(nodes.every(node => node.state === 'pending'))
  const extension = run.workflow.nodes.find(node => node.nodeId === 'extension')
  assert.deepEqual(extension.extensionBinding, item.binding)
  assert.equal(extension.params.expected_manifest_sha256, item.binding.manifest_sha256)
  const files = run.workflow.nodes.find(node => node.nodeId === 'files')
  assert.deepEqual(files.params.batch.content, [{ path: source, kind: 'file', sizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex') }])
  assert.equal((await tools.validate({ workflow: run.workflow }, { agent: owner })).ok, true)
  assert.equal(host.listRuns(owner.id).length, 1)
  assert.deepEqual(host.listRuns(other.id), [])
  await assert.rejects(host.backfillSessionDraft(owner, request), { code: 'STALE_WORKFLOW_DRAFT' })
  const db = new DatabaseSync(databasePath, { readOnly: true })
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 4)
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'workflow_%' ORDER BY name")
      .all().map(row => row.name), ['workflow_artifacts', 'workflow_nodes', 'workflow_revisions', 'workflow_runs',
      'workflow_samples', 'workflow_step_receipts'])
  } finally { db.close() }
})

test('Host rejects a handoff from another Session or a replaced live Agent', async t => {
  const { host, owner, other, install, activate, replaceOwner } = await setup(t)
  const workflow = makeWorkflow()
  const draft = host.saveSessionDraft(owner, workflow)
  const otherDraft = host.saveSessionDraft(other, workflow)
  assert.equal(otherDraft.draftRevisionDigest, draft.draftRevisionDigest)
  const handoff = host.requestDraftCreation(owner, draft, 'extension', missing)
  const item = install()
  activate(item)
  const request = backfill(handoff, item)
  await assert.rejects(host.backfillSessionDraft(other, request), { code: 'STALE_WORKFLOW_DRAFT' })
  const successor = replaceOwner()
  await assert.rejects(host.backfillSessionDraft(owner, request), { code: 'SESSION_UNAVAILABLE' })
  await assert.rejects(host.backfillSessionDraft(successor, request), { code: 'STALE_WORKFLOW_DRAFT' })
  assert.deepEqual(host.listRuns(owner.id), [])
  assert.deepEqual(host.listRuns(other.id), [])
})

test('draft edits during content preparation and superseded handoffs refuse backfill', async t => {
  const { host, owner, install, activate, directory } = await setup(t)
  const workflow = batchWorkflow(host, directory)
  const draft = host.saveSessionDraft(owner, workflow)
  const handoff = host.requestDraftCreation(owner, draft, 'extension', missing)
  const item = install()
  activate(item)
  const request = backfill(handoff, item)
  const running = host.backfillSessionDraft(owner, request)
  const edited = host.saveSessionDraft(owner, { ...workflow, name: 'Edited during preparation' }, draft)
  await assert.rejects(running, { code: 'STALE_WORKFLOW_DRAFT' })
  const restored = host.saveSessionDraft(owner, workflow, edited)
  assert.deepEqual(restored, draft)
  host.requestDraftCreation(owner, restored, 'extension', missing)
  await assert.rejects(host.backfillSessionDraft(owner, request), { code: 'STALE_CREATION_HANDOFF' })
  assert.deepEqual(host.listRuns(owner.id), [])
})

test('cancelled preparation allows a retry and concurrent backfills commit only one run', async t => {
  const { host, owner, install, activate, directory } = await setup(t)
  const draft = host.saveSessionDraft(owner, batchWorkflow(host, directory))
  const handoff = host.requestDraftCreation(owner, draft, 'extension', missing)
  const item = install()
  activate(item)
  const request = backfill(handoff, item)
  const cancellation = new AbortController()
  const cancelled = host.backfillSessionDraft(owner, request, cancellation.signal)
  cancellation.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  assert.deepEqual(host.listRuns(owner.id), [])

  const results = await Promise.allSettled([host.backfillSessionDraft(owner, request), host.backfillSessionDraft(owner, request)])
  const rejected = results.find(result => result.status === 'rejected')
  assert.deepEqual(results.map(result => result.status).sort(), ['fulfilled', 'rejected'])
  assert.equal(rejected.reason.code, 'STALE_WORKFLOW_DRAFT')
  assert.equal(host.listRuns(owner.id).length, 1)
})

test('Host refuses unsigned, inactive and revoked snapshots, including deactivation during preparation', async t => {
  const { host, owner, install, activate, revoke, directory } = await setup(t)
  const draft = host.saveSessionDraft(owner, batchWorkflow(host, directory))
  const handoff = host.requestDraftCreation(owner, draft, 'extension', missing)
  const unsigned = install({ version: 'unsigned', signed: false })
  activate(unsigned)
  await assert.rejects(host.backfillSessionDraft(owner, backfill(handoff, unsigned)), { code: 'EXTENSION_SNAPSHOT_INVALID' })

  const approved = install()
  const request = backfill(handoff, approved)
  await assert.rejects(host.backfillSessionDraft(owner, request), { code: 'EXTENSION_NOT_ACTIVE' })
  activate(approved)
  const running = host.backfillSessionDraft(owner, request)
  activate()
  await assert.rejects(running, { code: 'EXTENSION_NOT_ACTIVE' })
  activate(approved)
  revoke({ by: 'snapshotId', value: approved.binding.snapshot_id, trustDomain: 'local-authoring' })
  await assert.rejects(host.backfillSessionDraft(owner, request), { code: 'EXTENSION_REVOKED' })
  assert.deepEqual(host.listRuns(owner.id), [])
})

test('Host rejects forbidden and unknown requests and keeps an invalid graph out of the ledger', async t => {
  const { host, owner, install, activate } = await setup(t)
  const workflow = makeWorkflow()
  workflow.edges.push({ edgeId: 'bad', fromNodeId: 'missing', fromPort: 'output', toNodeId: 'extension', toPort: 'input' })
  const draft = host.saveSessionDraft(owner, workflow)
  for (const status of ['forbidden', 'unknown']) {
    const guidance = planCapabilityGap({ status, reason: 'unavailable', capability: 'measure' })
    assert.throws(() => host.requestDraftCreation(owner, draft, 'extension', guidance), { code: 'CREATION_MODE_NOT_ELIGIBLE' })
  }
  const handoff = host.requestDraftCreation(owner, draft, 'extension', missing)
  const item = install()
  activate(item)
  await assert.rejects(host.backfillSessionDraft(owner, backfill(handoff, item)), { code: 'UNKNOWN_NODE' })
  assert.deepEqual(host.listRuns(owner.id), [])
})

test('Host draft preview exposes the signed Processing ports and projected metric input', async t => {
  const store = await setup(t)
  for (const variant of ['script', 'model']) {
    const item = installProcessing(store, variant)
    store.activate(item)
    item.workflow.nodes.push({ nodeId: 'files', kind: 'input', params: { dataType: 'scene[]' } })
    const { preview } = store.host.draftCsvBatch(item.workflow, 'files', {
      keyFields: ['site'],
      sources: { scene: { columns: { site: 'string', file: 'path' }, inputs: { image: 'file' }, csv: 'site,file\nA,tile.tif' } },
    })
    const ports = preview.ports.find(port => port.nodeId === 'extension')
    assert.deepEqual(ports.inputs, [{ name: 'input', dataType: 'vector', crs: 'projected', unit: 'meter' }])
    assert.deepEqual(ports.outputs, [
      { name: 'output', dataType: 'vector', crs: 'same_as_input', unit: 'same_as_input' },
      { name: 'files', dataType: 'workspace-file[]', crs: 'not_spatial', unit: 'unitless' },
      { name: 'receipt_ref', dataType: 'receipt-ref', crs: 'not_spatial', unit: 'unitless' },
    ])
  }
})
