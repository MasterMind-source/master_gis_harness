import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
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
