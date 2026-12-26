/** Author, approve and rerun an inventory DAG, then trace both revisions to Host checkpoints. */
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { sha } from '../g8-host.mjs'

const database = 'home/gis-workflow.sqlite'
const workflowId = 'creek-inventory-review'
const workflowName = 'Creek inventory review'
const sourceNode = 'inventory-source'
const checkNode = 'reference-inventory'
const reference = 'workspace.reference'
const create = 'gis.workflow.create'
const status = 'gis.workflow.status'
const revise = 'gis.workflow.propose_revision'
const sources = ['creek-inventory.geojson', 'creek-inventory-updated.geojson']
const points = [[-77.0638, 38.9364], [-77.0625, 38.9329], [-77.0616, 38.9297]]
const inventories = [points.slice(0, 2), points].map(coordinates => JSON.stringify({
  type: 'FeatureCollection', features: coordinates.map((point, index) => ({ type: 'Feature', id: index + 1,
    geometry: { type: 'Point', coordinates: point }, properties: { station: `Creek station ${index + 1}` } })),
}) + '\n')
const rationale = 'Use the updated creek inventory with the added downstream station.'
const createPrompt = `请创建工作流 ${workflowId}（${workflowName}）作为待审批的修订 1。输入节点 ${sourceNode} 提供 ${sources[0]}，类型为 workspace-file。将输入节点的 output 连接到 ${checkNode} 的 path，由 ${reference} 核对文件引用。请返回运行 ID，并等待我在工作流面板批准和运行。`
const revisePrompt = `第一版已运行。请查询同一运行的最新状态，再提议修订 2，只把 ${sourceNode} 的路径改成 ${sources[1]}。理由请使用 “${rationale}” 并等待我在工作流面板批准。`
const statusPrompt = '请查询同一运行的最终修订号、运行状态和已完成的节点数。'

function workflow(revision) {
  return {
    schemaVersion: 'gis-workflow.v2', workflowId, name: workflowName, assetSnapshotDigest: 'none', revision,
    budget: { maxNodes: 12, maxWallClockSec: 20, maxCpuThreads: 1, maxRamMiB: 128, allowGpu: false, maxFanOutItems: 3 },
    nodes: [
      { kind: 'input', nodeId: sourceNode, params: { dataType: 'workspace-file', path: sources[revision - 1] } },
      { kind: 'tool', nodeId: checkNode, toolName: reference, params: {} },
    ],
    edges: [{ edgeId: 'inventory-path', fromNodeId: sourceNode, fromPort: 'output', toNodeId: checkNode, toPort: 'path' }],
  }
}

function latestReadback(request) {
  const blocks = request.messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
  const result = blocks.findLast(block => block.type === 'tool_result')
  assert(result?.content[0]?.type === 'text' && !result.is_error, 'DAG_REPLAY_RESULT')
  const receipt = JSON.parse(result.content[0].text)
  assert(receipt.success === true && receipt.readback?.runId, 'DAG_REPLAY_RECEIPT')
  return receipt.readback
}

function prepare() {
  let runId
  const statusCall = () => {
    assert(runId, 'DAG_REPLAY_RUN_ID')
    return { toolCalls: [{ name: status, input: { runId } }] }
  }
  return {
    liveArgs: ['--enable-tools'],
    web: { maxTurns: 3 },
    async stageWorkspace({ workspace, signal }) {
      for (const [index, path] of sources.entries()) {
        await writeFile(join(workspace, path), inventories[index], { flag: 'wx', mode: 0o600, signal })
      }
    },
    replay: { turns: [
      { prompt: createPrompt, replies: [{ toolCalls: [{ name: create, input: { workflow: workflow(1) } }] }, request => {
        const created = latestReadback(request)
        assert(created.revision === 1 && created.state === 'awaiting_approval', 'DAG_REPLAY_DRAFT')
        runId = created.runId
        return { text: `运行 ${runId} 的修订 1 已创建，等待批准。` }
      }] },
      { prompt: revisePrompt, replies: [statusCall, request => {
        const current = latestReadback(request)
        assert(current.runId === runId && current.revision === 1 && current.state === 'completed', 'DAG_REPLAY_BASELINE')
        return { toolCalls: [{ name: revise, input: { runId, expectedRevision: current.revision,
          expectedLeaseGeneration: current.leaseGeneration, workflow: workflow(2), rationale } }] }
      }, request => {
        const updated = latestReadback(request)
        assert(updated.runId === runId && updated.revision === 2, 'DAG_REPLAY_REVISION')
        return { text: `运行 ${runId} 已更新到修订 ${updated.revision}，状态为 ${updated.state}。` }
      }] },
      { prompt: statusPrompt, replies: [statusCall, request => {
        const current = latestReadback(request)
        return { text: `修订 ${current.revision}，运行状态 ${current.state}，已完成 ${current.completedNodes}/${current.totalNodes} 个节点。` }
      }] },
    ] },
  }
}

function hostReceipt(observation, name, matches) {
  const call = observation.native.toolCalls.find(item => item.name === name && matches(item.arguments))
  const result = call?.result
  const receipt = result?.receipt
  assert(result && !result.isError && receipt?.success === true && receipt.tool === name &&
    receipt.callId === call.toolCallId && receipt.sessionId === observation.reply.sessionId, 'DAG_TOOL_FAILED')
  return receipt
}

function sqliteChecks(root, created, revised, completed, first, second) {
  const { runId, graphDigest, paramsDigest, assetSnapshotDigest, budgetDigest, leaseGeneration } = completed
  const db = new DatabaseSync(join(root, database), { readOnly: true })
  try {
    const { audit_json } = db.prepare('SELECT audit_json FROM workflow_revisions WHERE run_id=? AND revision=2').get(runId)
    const audit = JSON.parse(audit_json)
    assert.equal(audit.rationale, rationale, 'DAG_REVISION_RATIONALE')
    assert.equal(audit.approvalPreserved, false, 'DAG_REVISION_APPROVAL')
    assert.deepEqual(audit.changedParams, [{ nodeId: sourceNode,
      before: { path: sources[0] }, after: { path: sources[1] } }], 'DAG_REVISION_PARAMETERS')
    assert.equal(audit.before.paramsDigest, created.readback.paramsDigest, 'DAG_REVISION_INPUT')
    assert.equal(audit.after.paramsDigest, revised.readback.paramsDigest, 'DAG_REVISION_OUTPUT')
    const pin = db.prepare(`SELECT workflow_json FROM workflow_runs WHERE run_id=?`).get(runId)
    const graph = JSON.parse(pin.workflow_json)
    assert.equal(graph.nodes.find(node => node.nodeId === sourceNode)?.params.path, sources[1], 'DAG_PERSISTED_SOURCE')
    assert.deepEqual(graph.edges, workflow(2).edges, 'DAG_PERSISTED_EDGES')

    const checkpoint = db.prepare(`SELECT verified_facts_json FROM workflow_nodes WHERE run_id=? AND node_id=?`).get(runId, checkNode)
    const fact = JSON.parse(checkpoint.verified_facts_json).find(item => item.name === 'fileBytes')
    assert(fact?.value === Buffer.byteLength(inventories[1]) && fact.unit === 'bytes' && fact.sources.length > 0 &&
      /^[a-f0-9]{64}$/u.test(fact.readbackHash), 'DAG_NODE_FACT')
    const check = (table, where, expected) => ({ kind: 'sqlite', path: database, table, where: { run_id: runId, ...where }, expected })
    return [
      check('workflow_runs', {}, { workflow_id: workflowId, session_id: created.sessionId, revision: 2,
        state: 'completed', approved_by: 'remote-operator', graph_digest: graphDigest, params_digest: paramsDigest,
        asset_snapshot_digest: assetSnapshotDigest, budget_digest: budgetDigest, lease_generation: leaseGeneration,
        error_json: null, workflow_json: pin.workflow_json }),
      check('workflow_revisions', { revision: 2 }, { audit_json }),
      check('workflow_nodes', { node_id: sourceNode }, { revision: 2, state: 'completed', verified: 1,
        outputs_json: JSON.stringify({ output: sources[1] }) }),
      check('workflow_nodes', { node_id: checkNode }, { revision: 2, state: 'completed', attempt: 1,
        verified: 1, receipt_digest: second.digest, verified_facts_json: checkpoint.verified_facts_json }),
      ...[first, second].map(({ seq, revision, digest }) => check('workflow_step_receipts', { execution_seq: seq },
        { step_id: checkNode, item_key: '', revision, attempt: 1, tool_name: reference, step_status: 'completed', receipt_digest: digest })),
    ]
  } finally {
    db.close()
  }
}

async function run(ctx) {
  const { page, turn, snap, observe, recordAction, recordApproval, verifyResult, root, signal } = ctx
  const column = page.locator('[data-rightbar-col]')
  const pane = column.getByRole('region', { name: /^(工作流|Workflow)$/u }).filter({ visible: true })
  const conversation = page.locator('[data-conversation-session]:visible')
  const revisionText = revision => new RegExp(`^(修订|Rev) #${revision}$`, 'u')
  const header = pane.locator(':scope > header')
  let state = 'workspace'

  async function step(id, after, work, kind = 'action') {
    try {
      const result = await work()
      recordAction({ id, kind, before: state, after, outcome: 'succeeded' })
      state = after
      return result
    } catch (error) {
      signal.throwIfAborted()
      const alert = pane.getByRole('alert').or(conversation.getByRole('alert')).filter({ visible: true }).first()
      if (await alert.isVisible()) {
        const message = (await alert.innerText()).trim().slice(0, 300)
        if (message) observe({ key: 'workflow-pane-alert', kind: 'ui-error', severity: 'blocking', step: id, message })
      }
      recordAction({ id, kind, before: state, after: state, outcome: 'failed',
        code: error.name === 'TimeoutError' ? 'TIMEOUT' : 'DAG_WEB_STEP' })
      throw error
    }
  }

  const created = await step('author-workflow', 'draft-1', async () => {
    const receipt = hostReceipt(await turn(createPrompt), create, args => args?.workflow?.workflowId === workflowId)
    assert(receipt.readback.revision === 1 && receipt.readback.state === 'awaiting_approval' &&
      receipt.readback.totalNodes === 2, 'DAG_INITIAL_DRAFT')
    return receipt
  })
  const { runId } = created.readback

  await step('open-workflow-pane', 'workflow-pane', async () => {
    const expand = page.locator('[data-sidebar-right-expand]:visible')
    if (await expand.isVisible()) await expand.click()
    const guide = column.locator('[data-sidebar-right-guide-entry="workflow"]:visible')
    if (await guide.isVisible()) await guide.click()
    else if (!await pane.isVisible()) await column.getByRole('tab', { name: /^(工作流|Workflow)$/u }).click()
    await pane.getByRole('heading', { name: workflowName, exact: true }).waitFor()
  })

  let deployment
  async function approveAndRun({ revision, graphDigest, paramsDigest, assetSnapshotDigest, budgetDigest }) {
    await step('approve-revision-' + revision, `approved-${revision}`, async () => {
      const summaries = pane.getByRole('region', { name: /^(待批准的运行摘要|Digests awaiting approval)$/u })
      const approval = summaries.filter({ has: page.getByText(revisionText(revision)) })
      await approval.getByText(revisionText(revision)).waitFor()
      if (revision === 2) {
        const stale = summaries.filter({ has: page.getByText(revisionText(1)) })
        if (await stale.isVisible()) {
          observe({ key: 'workflow-stale-approval', kind: 'ui-error', severity: 'major',
            step: 'Review revision 2', message: '修订 2 等待批准时，面板仍显示修订 1 的待批准摘要。' })
          await stale.scrollIntoViewIfNeeded()
          await snap('stale-approval')
        }
      }
      const approve = approval.getByRole('button', { name: /^(批准|Approve)$/u })
      await approve.scrollIntoViewIfNeeded()
      await snap('approval-' + revision)
      const displayed = await approval.locator('dd code').evaluateAll(nodes => nodes.map(node => node.title))
      const expected = [graphDigest, paramsDigest, assetSnapshotDigest, budgetDigest]
      assert.deepEqual(displayed, expected, 'DAG_APPROVAL_DIGESTS')
      const entry = { id: `${runId}-revision-${revision}`, action: `批准工作流修订 ${revision}` }
      recordApproval({ ...entry, outcome: 'pending' })
      await approve.click()
      const confirmed = header.getByText(/^(已批准|Approved)$/u, { exact: true })
      await confirmed.waitFor()
      await header.getByText(revisionText(revision)).waitFor()
      const db = new DatabaseSync(join(root, database), { readOnly: true })
      try {
        const row = db.prepare("SELECT approval_id FROM workflow_runs WHERE run_id=? AND revision=? AND state='ready'").get(runId, revision)
        const binding = /^deployment-v1:([a-f0-9]{64}):[a-f0-9-]{36}$/u.exec(row?.approval_id)
        assert(binding && (!deployment || deployment === binding[1]), 'DAG_APPROVAL_DEPLOYMENT')
        deployment = binding[1]
      } finally {
        db.close()
      }
      recordApproval({ ...entry, outcome: 'allowed-once' })
    })
    await step('execute-revision-' + revision, `completed-${revision}`, async () => {
      await pane.getByRole('button', { name: /^(运行|Run)$/u }).click()
      const complete = header.getByText(/^(已完成|Completed)$/u, { exact: true })
      const failed = header.getByText(/^(失败|Failed|已隔离|Quarantined)$/u, { exact: true })
      await complete.or(failed).waitFor({ timeout: 30000 })
      if (await failed.isVisible()) {
        observe({ key: 'workflow-execution-failed', kind: 'ui-error', severity: 'blocking',
          step: `Run revision ${revision}`, message: (await failed.innerText()).trim() })
        await snap('execution-failed-' + revision)
      }
      assert(await complete.isVisible(), 'DAG_EXECUTION_FAILED')
      await header.getByText(revisionText(revision)).waitFor()
    }, 'continuation')
  }

  const inspector = pane.getByRole('region', { name: checkNode, exact: true })
  let sawRawEvidence = false
  async function inspectReceipt(revision, historical = false) {
    const label = historical ? '(历史凭据|Historical receipt)' : '(当前凭据|Current receipt)'
    const summary = inspector.locator('details > summary').filter({ hasText:
      new RegExp(`^${label} · #\\d+ · (修订|Rev) #${revision}$`, 'u') })
    await summary.click()
    const seq = Number((await summary.innerText()).match(/· #(\d+) ·/u)?.[1])
    const detail = summary.locator('..')
    const digest = await detail.locator('code[title]').getAttribute('title')
    assert(Number.isSafeInteger(seq) && seq > 0 && /^[a-f0-9]{64}$/u.test(digest), 'DAG_DISPLAYED_RECEIPT')
    const raw = detail.locator('pre:visible').first()
    if (await raw.isVisible() && /^\s*[\[{]/u.test(await raw.innerText())) {
      const facts = JSON.parse(await raw.innerText())
      assert(Array.isArray(facts) && facts.some(fact => fact.name === 'fileBytes' &&
        fact.value === Buffer.byteLength(inventories[revision - 1])), 'DAG_DISPLAYED_FACT')
      if (!sawRawEvidence) {
        observe({ key: 'raw-node-evidence', kind: 'raw-json-wall', severity: 'major',
          step: 'Inspect node evidence in WorkflowPane', message: '展开节点凭据后，面板用原始 JSON 展示已核验事实。' })
        sawRawEvidence = true
      }
      await raw.scrollIntoViewIfNeeded()
    } else await summary.scrollIntoViewIfNeeded()
    await snap(historical ? 'receipt-history' : 'node-evidence-' + revision)
    return { seq, digest, revision }
  }

  const node = pane.getByRole('button', { name: checkNode, exact: true })
  await approveAndRun(created.readback)
  const first = await step('inspect-first-node', 'evidence-1', async () => {
    await node.click()
    return inspectReceipt(1)
  })

  const revised = await step('revise-source', 'draft-2', async () => {
    const observation = await turn(revisePrompt)
    const baseline = hostReceipt(observation, status, args => args?.runId === runId).readback
    assert(baseline.state === 'completed' && baseline.revision === 1, 'DAG_BASELINE_STATUS')
    const receipt = hostReceipt(observation, revise, args => args?.runId === runId && args.expectedRevision === 1 &&
      args.expectedLeaseGeneration === baseline.leaseGeneration)
    assert(receipt.readback.runId === runId && receipt.readback.revision === 2 &&
      receipt.readback.state === 'awaiting_approval' && receipt.readback.disposition === 'approval_gate', 'DAG_REVISION_GATE')
    return receipt
  }, 'continuation')
  await approveAndRun(revised.readback)

  const second = await step('compare-node-evidence', 'evidence-2', async () => {
    if (!await inspector.isVisible()) await node.click()
    const current = await inspectReceipt(2)
    await inspector.getByRole('button', { name: /^(凭据历史|Receipt history)$/u }).click()
    assert.deepEqual(await inspectReceipt(1, true), first, 'DAG_EVIDENCE_HISTORY')
    assert(current.seq > first.seq && current.digest !== first.digest, 'DAG_EVIDENCE_REVISION')
    return current
  })

  const completed = await step('confirm-workflow-status', 'confirmed', async () => {
    const { readback } = hostReceipt(await turn(statusPrompt), status, args => args?.runId === runId)
    assert(readback.runId === runId && readback.workflowId === workflowId && readback.revision === 2 &&
      readback.state === 'completed' && readback.completedNodes === 2 && !readback.queued, 'DAG_FINAL_STATUS')
    return readback
  }, 'continuation')
  await verifyResult([
    ...sqliteChecks(root, created, revised, completed, first, second),
    ...sources.map((path, index) => ({ kind: 'workspace-file', path, sha256: sha(inventories[index]),
      sizeBytes: Buffer.byteLength(inventories[index]) })),
  ])
}

export default { id: 'dag-author', prepare, run }
