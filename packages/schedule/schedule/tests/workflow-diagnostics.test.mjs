import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as WorkflowTools from '@deepseek-ai/dsh-gis-agent-planning/workflow-dag'
import { matchesReceiptV2 } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { parseWorkflow } from '../src/frozen-workflow.ts'
import GisWorkflowDagHost from '../src/workflow-dag-host.ts'

const sessionId = 'csv-session'
const workflow = {
  schemaVersion: 'gis-workflow.v2', workflowId: 'csv-batch', name: 'CSV batch', revision: 1, assetSnapshotDigest: 'none',
  budget: { maxNodes: 4, maxFanOutItems: 8, maxWallClockSec: 10, maxCpuThreads: 1, maxRamMiB: 128, allowGpu: false },
  nodes: [
    { nodeId: 'files', kind: 'input', params: { dataType: 'scene[]' } },
    { nodeId: 'each', kind: 'fan_out', params: { dataType: 'scene' } },
  ],
  edges: [{ edgeId: 'inputs', fromNodeId: 'files', fromPort: 'output', toNodeId: 'each', toPort: 'input' }],
}

const draft = csv => ({
  keyFields: ['site', 'year'],
  sources: { scene: { columns: { site: 'string', year: 'year', file: 'path' }, inputs: { image: 'file' }, csv } },
})
const accepted = draft('site,year,file,extra\nNorth,2025,tile.tif,unapproved-value')
const scan = { entries: [{ path: 'tile.tif', type: 'file' }], nextCursor: null, truncated: false }

async function withHost(operation) {
  const directory = mkdtempSync(join(tmpdir(), 'workflow-csv-host-'))
  const priorBroker = process.env.GIS_RESOURCE_BROKER_DB
  process.env.GIS_RESOURCE_BROKER_DB = join(directory, 'broker.sqlite')
  const ctx = new Context()
  const agent = { id: sessionId, session: { id: sessionId, header: { cwd: directory } } }
  try {
    ctx.provide('agents', { get: id => id === sessionId ? agent : undefined })
    ctx.provide('gisAgentPlanning', {})
    await ctx.plugin(GisWorkflowDagHost, { databasePath: join(directory, 'workflows.sqlite') })
    await operation(ctx.gisWorkflowDag, ctx.gisWorkflowDagTools, agent, directory, ctx)
  } finally {
    try { await ctx.fiber.dispose() } finally {
      if (priorBroker === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
      else process.env.GIS_RESOURCE_BROKER_DB = priorBroker
      rmSync(directory, { recursive: true, force: true })
    }
  }
}

function refusal(code, verify) {
  return error => {
    assert.equal(error.code, 'gis-workflow/refused')
    assert.equal(error.details.code, code)
    verify(error.details, error.message)
    return true
  }
}

test('Host CSV preflight projects the approved fields and prepares real content only when creating the run', async () => {
  await withHost(async (host, _, _agent, directory) => {
    const preview = host.draftCsvBatch(workflow, 'files', accepted, scan)
    const batch = preview.workflow.nodes[0].params.batch
    assert.deepEqual(batch.sources.scene.rows, [{ site: 'North', year: '2025', file: 'tile.tif' }])
    assert.equal('content' in batch, false)
    assert.equal('batch' in workflow.nodes[0].params, false)
    assert.deepEqual(host.listRuns(sessionId), [])
    const content = [{ path: 'tile.tif', sizeBytes: 1, kind: 'file', sha256: 'f'.repeat(64) }]
    assert.throws(() => host.draftCsvBatch(workflow, 'files', { ...accepted, content }),
      refusal('UNTRUSTED_BATCH_CONTENT', (detail, message) => {
        assert.equal(detail.location.field, 'params.batch.content')
        assert.match(message, /measure the files before approval/u)
        assert.doesNotMatch(JSON.stringify(detail), /ffffffff/u)
      }))

    const bytes = 'actual source bytes'
    writeFileSync(join(directory, 'tile.tif'), bytes)
    const forged = structuredClone(preview.workflow)
    forged.nodes[0].params.batch.content = content
    const created = await host.createRun(sessionId, { workflow: forged })
    assert.equal(created.run.state, 'awaiting_approval')
    assert.notEqual(created.run.paramsDigest, preview.preview.paramsDigest)
    assert.deepEqual(created.run.workflow.nodes[0].params.batch.content, [{
      path: 'tile.tif', kind: 'file', sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    }])
    assert.throws(() => host.approveRun(sessionId, {
      runId: created.run.runId, ...created.fence, graphDigest: preview.preview.graphDigest,
      paramsDigest: preview.preview.paramsDigest, budgetDigest: preview.preview.budgetDigest,
      assetSnapshotDigest: preview.preview.assetSnapshotDigest,
    }), refusal('APPROVAL_DIGEST_MISMATCH', (detail, message) => {
      assert.match(message, /fresh approval/u)
      assert.doesNotMatch(JSON.stringify(detail), /[a-f0-9]{64}/u)
    }))
  })
})

test('Host refuses incomplete scans and reports original CSV positions for collisions and invalid types', async () => {
  await withHost(async host => {
    for (const state of [{ truncated: true }, { nextCursor: 'private-cursor' }, { nextOffset: 1 }]) {
      assert.throws(() => host.draftCsvBatch(workflow, 'files', accepted, { ...scan, ...state }),
        refusal('INCOMPLETE_WORKSPACE_SCAN', (detail, message) => {
          assert.deepEqual(detail.location, { nodeId: 'files' })
          assert.match(message, /remaining pages/u)
          assert.doesNotMatch(JSON.stringify(detail), /private-cursor/u)
        }))
    }
    const duplicate = draft('site,year,file,extra\n Café ,2025,tile.tif,"one\nline"\nCafe\u0301,2025,tile.tif,other')
    assert.throws(() => host.draftCsvBatch(workflow, 'files', duplicate, scan),
      refusal('DUPLICATE_BATCH_KEY', (detail, message) => {
        assert.deepEqual(detail.location, { file: 'scene', row: 4, nodeId: 'files', key: 'keyFields' })
        assert.deepEqual(detail.conflict, { file: 'scene', row: 2, nodeId: 'files', key: 'keyFields' })
        assert.match(message, /unique combination of key fields/u)
        assert.doesNotMatch(JSON.stringify(detail), /Café|2025|tile\.tif/u)
      }))
    assert.throws(() => host.draftCsvBatch(workflow, 'files', draft('file,year,site\ntile.tif,private-value,North')),
      refusal('INVALID_BATCH_FIELD', (detail, message) => {
        assert.deepEqual(detail.location, { file: 'scene', row: 2, column: 2, field: 'year', nodeId: 'files' })
        assert.match(message, /declared column type/u)
        assert.doesNotMatch(JSON.stringify(detail), /private-value/u)
      }))
    const wrongType = { ...accepted, sources: { ...accepted.sources, tiles: {
      columns: { site: 'string', year: 'integer', file: 'path' }, inputs: { elevation: 'file' },
      csv: 'site,year,file\nNorth,2025,tile.tif',
    } } }
    assert.throws(() => host.draftCsvBatch(workflow, 'files', wrongType, scan),
      refusal('TYPE_MISMATCH', (detail, message) => {
        assert.deepEqual(detail.location, { file: 'tiles', column: 2, field: 'year', nodeId: 'files' })
        assert.match(message, /same types for key columns/u)
      }))
    assert.deepEqual(host.listRuns(sessionId), [])
  })
})

test('missing files and invalid workflow schemas give safe remediation on tool and Remote readback', async () => {
  await withHost(async (host, tools, agent) => {
    assert.throws(() => host.draftCsvBatch(workflow, 'files', accepted, { ...scan, entries: [] }),
      refusal('MISSING_WORKSPACE_FILE', (detail, message) => {
        assert.deepEqual(detail.location, { file: 'scene', row: 2, column: 3, field: 'file', nodeId: 'files' })
        assert.match(message, /workspace-relative path/u)
        assert.doesNotMatch(JSON.stringify(detail), /tile\.tif/u)
      }))
    const projected = host.draftCsvBatch(workflow, 'files', accepted).workflow
    await assert.rejects(host.createRun(sessionId, { workflow: projected }),
      refusal('INVALID_BATCH_FIELD', (detail, message) => {
        assert.equal(detail.location.field, 'params.batch.content')
        assert.match(message, /restore the missing file/u)
        assert.doesNotMatch(JSON.stringify(detail), /tile\.tif/u)
      }))
    const invalid = { ...workflow, nodes: [{ ...workflow.nodes[0], kind: 'private-invalid-value' }] }
    const result = await tools.validate({ workflow: invalid }, { agent })
    assert.equal(result.ok, false)
    assert.equal(result.readback.diagnostic.code, 'INVALID_WORKFLOW')
    assert.deepEqual(result.readback.diagnostic.location, { field: 'nodes.0.kind' })
    assert.match(result.readback.diagnostic.remediation, /workflow schema/u)
    assert.doesNotMatch(JSON.stringify(result), /private-invalid-value/u)
  })
})

test('v2 draft validation, creation and Remote refusals preserve all schema issues', async () => {
  await withHost(async (host, tools, agent) => {
    const invalid = {
      ...workflow, budget: { ...workflow.budget, maxRamMiB: 'private-ram' },
      nodes: [{ ...workflow.nodes[0], kind: 'private-kind' }],
      edges: [{ ...workflow.edges[0], fromPort: 'private port', 'edgeId.private-key': 'private-edge' }],
      'nodes.0.kind.private-key': 'private-root',
    }
    const verify = (detail, message) => {
      assert.equal(detail.location.field, 'budget.maxRamMiB')
      assert.deepEqual(detail.issues.map(issue => issue.field), [
        'budget.maxRamMiB', 'nodes.0.kind', 'edges.0.fromPort', 'edges.0', undefined,
      ])
      assert.match(detail.issues.at(-1).hint, /outside the schema/u)
      assert.doesNotMatch(JSON.stringify({ detail, message }), /private/u)
    }
    for (const action of ['validate', 'create']) {
      const result = await tools[action]({ workflow: invalid }, { agent })
      assert.equal(result.ok, false)
      assert.equal(result.readback.diagnostic.code, 'INVALID_WORKFLOW')
      verify(result.readback.diagnostic)
    }
    await assert.rejects(host.createRun(sessionId, { workflow: invalid }), refusal('INVALID_WORKFLOW', verify))
    assert.deepEqual(host.listRuns(sessionId), [])
  })
})

test('Remote request errors preserve sibling fields and a safe root hint', async () => {
  await withHost(async host => {
    assert.throws(() => host.startRun(sessionId, {
      runId: 'private-id', expectedRevision: 'private-revision', expectedLeaseGeneration: -1, 'private-key': 'private-value',
    }), refusal('INVALID_WORKFLOW_REQUEST', (detail, message) => {
      assert.equal(detail.path, 'runId')
      assert.deepEqual(detail.issues.map(issue => issue.field), ['runId', 'expectedRevision', 'expectedLeaseGeneration', undefined])
      assert.match(detail.issues.at(-1).hint, /outside the schema/u)
      assert.doesNotMatch(JSON.stringify({ detail, message }), /private/u)
    }))
  })
})

test('frozen v1 import retains source, binding and step locations and root guidance', async () => {
  await withHost(async (host, tools, agent) => {
    const options = { workflowId: workflow.workflowId, name: workflow.name, assetSnapshotDigest: 'none', budget: workflow.budget }
    const step = { callId: 'inspect', tool: 'raster.inspect', expect: 'success', parameters: { input: '$sample' } }
    const frozen = {
      version: 'workflow.v1', source: { sessionId, eventCount: 2, sha256: 'a'.repeat(64), verified: true },
      binding: { type: 'workspace-file', placeholder: '$sample', original: 'sample.tif' }, steps: [step],
    }
    const invalid = {
      ...frozen, source: { ...frozen.source, sha256: 'private-digest' },
      binding: { ...frozen.binding, original: '../private-path' },
      steps: [{ ...step, expect: 'private-expectation', 'parameters.private-key': 'private-value' }],
    }
    const fields = ['source.sha256', 'binding.original', 'steps.0.expect', 'steps.0']
    assert.throws(() => parseWorkflow(invalid), error => {
      assert.equal(error.code, 'INVALID_WORKFLOW')
      assert.deepEqual(error.report.issues.map(issue => issue.field), fields)
      assert.doesNotMatch(JSON.stringify({ message: error.message, error }), /private/u)
      return true
    })
    const rejected = await tools.import_v1({ workflow: invalid, options }, { agent })
    assert.equal(rejected.ok, false)
    assert.equal(rejected.readback.diagnostic.code, 'INVALID_WORKFLOW')
    assert.deepEqual(rejected.readback.diagnostic.issues.map(issue => issue.field), fields)
    assert.doesNotMatch(JSON.stringify(rejected), /private/u)

    const document = { ...frozen, steps: [{ ...step, parameters: { input: 'private-sample' } }] }
    const root = await tools.import_v1({ workflow: document, options }, { agent })
    assert.equal(root.ok, false)
    assert.deepEqual(root.readback.diagnostic.location, {})
    assert.equal(root.readback.diagnostic.issues.length, 1)
    assert.equal(root.readback.diagnostic.issues[0].field, undefined)
    assert.match(root.readback.diagnostic.issues[0].hint, /unique callId.*\$sample/u)
    assert.doesNotMatch(JSON.stringify(root), /private/u)
    assert.deepEqual(host.listRuns(sessionId), [])
  })
})

test('workflow approval reports policy guidance only for a never refusal and leaves the run pending', async () => {
  await withHost(async (host, tools, agent, directory, ctx) => {
    const guidance = { zh: '停止重试，等待切换到 workspace-write / ask。', en: 'Stop retrying until the user selects workspace-write / ask.' }
    let decision = { outcome: 'rejected', denial: { reason: 'policy-never', guidance } }
    ctx.provide('approval', {
      request: async () => assert.fail('approval requested twice'),
      requestDetailed: async () => decision,
    })
    writeFileSync(join(directory, 'tile.tif'), 'input')
    const plan = host.draftCsvBatch(workflow, 'files', accepted, scan)
    const { run, fence } = await host.createRun(sessionId, { workflow: plan.workflow })
    const { runId, graphDigest, paramsDigest, assetSnapshotDigest, budgetDigest } = run
    const input = { runId, graphDigest, paramsDigest, assetSnapshotDigest, budgetDigest, ...fence }
    const options = { agent, name: 'gis.workflow.approve', callId: 'review', signal: new AbortController().signal }
    const registered = new Map()
    ctx.provide('tools', { register(tool) {
      registered.set(tool.name, tool)
      return () => registered.delete(tool.name)
    } })
    await ctx.plugin(WorkflowTools)
    const tool = registered.get(options.name)
    const value = await tool.execute(input, options)
    const refused = JSON.parse(tool.output.render(input, value)[0].text)
    assert.equal(matchesReceiptV2(refused), true)
    assert.equal(refused.success, false)
    assert.equal(refused.readback.diagnostic.code, 'POLICY_DENIED')
    assert.equal(refused.readback.diagnostic.reason, 'policy-never')
    assert.equal(refused.readback.diagnostic.remediation, guidance.zh + ' ' + guidance.en)
    for (const outcome of ['rejected', 'cancelled', 'unavailable']) {
      decision = { outcome }
      const result = await tools.approve(input, options)
      assert.equal(result.ok, false)
      assert.equal(result.readback.diagnostic.code, 'POLICY_DENIED')
      assert.doesNotMatch(JSON.stringify(result.readback), /policy-never|workspace-write/u)
    }
    assert.equal(host.getRunSnapshot(sessionId, runId).run.state, 'awaiting_approval')
  })
})

test('the approval request and snapshot describe one measured manifest and bind the same review', async () => {
  await withHost(async (host, tools, agent, directory, ctx) => {
    const requests = []
    ctx.provide('approval', { request: async request => { requests.push(request); return 'allowed-once' } })
    for (const path of ['one.gpkg', 'two.gpkg']) writeFileSync(join(directory, path), path)
    const batch = {
      keyFields: ['site'],
      sources: { files: { columns: { site: 'string', path: 'path' }, inputs: { input: 'path' },
        rows: ['one', 'two'].map(site => ({ site, path: site + '.gpkg' })) } },
      outputs: { output: 'out/{site}.gpkg' },
    }
    const plan = { ...workflow, name: '修复地块', assetSnapshotDigest: 'c'.repeat(64), nodes: [
      { kind: 'input', nodeId: 'files', declaredCrs: 'EPSG:26918', declaredUnit: 'meter', params: { dataType: 'vector[]', batch } },
      { kind: 'fan_out', nodeId: 'each', params: { dataType: 'vector' } },
      { kind: 'tool', nodeId: 'fix', toolName: 'vector.geometry.repair', params: { output: 'fixed.gpkg' } },
    ], edges: [...workflow.edges, { edgeId: 'fix', fromNodeId: 'each', fromPort: 'output', toNodeId: 'fix', toPort: 'input' }] }
    const { run, fence, nodes, displayReason } = await host.createRun(sessionId, { workflow: plan })
    assert.match(displayReason.zh, /修复地块.*vector.geometry.repair/u)
    assert.match(displayReason.zh, /读取 one.gpkg.*two.gpkg.*写入 out\/\{site\}.gpkg/u)
    assert.match(displayReason.zh, /1 份清单.*2 个样本/u)
    assert.match(displayReason.zh, /预算上限 CPU 1.*128 MiB.*10 s.*仅 CPU.*矢量密集计算/u)
    assert.match(displayReason.zh, /覆盖风险/u)
    assert.equal(JSON.stringify(displayReason).includes(directory), false)
    assert.deepEqual(nodes.find(n => n.nodeId === 'each').fanOutProgress,
      { total: 2, completed: 0, succeeded: 0, reused: 0, skipped: 0, failed: 0, aborted: 0, pending: 2, running: 0 })
    const { runId, graphDigest, paramsDigest, assetSnapshotDigest, budgetDigest } = run
    const digests = { graphDigest, paramsDigest, assetSnapshotDigest, budgetDigest }
    const input = { runId, ...digests, ...fence }
    const options = { agent, name: 'gis.workflow.approve', callId: 'review', signal: new AbortController().signal }
    for (const key of Object.keys(digests)) {
      const rejected = await tools.approve({ ...input, [key]: '0'.repeat(64) }, options)
      assert.equal(rejected.readback.diagnostic.code, 'APPROVAL_DIGEST_MISMATCH')
    }
    for (const key of Object.keys(fence)) {
      const rejected = await tools.approve({ ...input, [key]: input[key] + 1 }, options)
      assert.equal(rejected.readback.diagnostic.code, 'STALE_REVISION_OR_LEASE')
    }
    assert.equal(requests.length, 0)
    assert.deepEqual(host.getRunSnapshot(sessionId, runId).displayReason, displayReason)
    assert.equal((await tools.approve(input, options)).readback.state, 'ready')
    assert.equal(requests.length, 1)
    for (const locale of ['en', 'zh']) {
      const prompt = requests[0].displayReason[locale]
      assert.ok(prompt.startsWith(displayReason[locale] + '\n'))
      for (const [key, value] of Object.entries({ ...digests, revision: run.revision, leaseGeneration: run.leaseGeneration })) {
        assert.ok(prompt.includes(`${key} ${value}`))
        assert.ok(!displayReason[locale].includes(`${key} ${value}`))
      }
    }
    for (const digest of Object.values(digests)) assert.ok(requests[0].reason.includes(digest))
    assert.match(requests[0].reason, /revision 1, lease generation 0/u)
    assert.equal(host.getRunSnapshot(sessionId, runId).displayReason, undefined)
  })
})

test('approval copy hides private paths and credentials and omits raw sample records', async () => {
  await withHost(async (host, _, _agent, directory) => {
    const plan = structuredClone(workflow)
    plan.name = 'api_key=private-value'
    plan.nodes[0].params.items = [
      join(directory, 'private.tif'), 'C:\\private\\data.tif', { path: 'tiles/ok.tif', token: 'private-value' },
    ]
    const { displayReason } = await host.createRun(sessionId, { workflow: plan })
    assert.doesNotMatch(JSON.stringify(displayReason), /private|workflow-csv-host|api_key/u)
    assert.match(displayReason.zh, /已隐藏.*tiles\/ok.tif/u)
    assert.match(displayReason.zh, /3 个样本/u)
    assert.match(displayReason.zh, /只读/u)
  })
})
