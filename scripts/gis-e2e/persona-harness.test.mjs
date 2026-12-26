/** Exercise the persona report entrypoints with isolated workspace and SQLite evidence. */
import assert from 'node:assert/strict'
import childProcess, { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { liveOptions } from './live-host.mjs'
import { requireMemoryGrant } from './live-options.mjs'
import {
  comparePersonaReports, loadPersona, PERSONA_IDS, runPersonaHarness, validatePersona, validatePersonaReport,
} from './persona-harness.mjs'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('./persona-harness.mjs', import.meta.url))
const personasDir = new URL('./personas/', import.meta.url)
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

async function isolated(t) {
  const root = await mkdtemp(join(tmpdir(), 'gis-persona-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

async function fixtureDrive(context, setup, interact) {
  const workspace = join(context.root, 'work')
  await mkdir(workspace)
  await setup.stageWorkspace?.({ ...context, workspace })
  await interact({})
}

const runSuite = (out, personas, options) => runPersonaHarness({
  out, personas, viewport: 'desktop', drive: fixtureDrive, ...options,
})

function resultFile({ workspace }, contents = 'verified output\n') {
  const path = 'result.txt'
  return writeFile(join(workspace, path), contents).then(() => ({
    kind: 'workspace-file', path, sha256: sha(contents), sizeBytes: Buffer.byteLength(contents),
  }))
}

function sqliteResult(context) {
  const path = 'workflow.sqlite'
  const db = new DatabaseSync(join(context.root, path))
  try {
    db.exec("CREATE TABLE runs (id TEXT, revision INTEGER, state TEXT); INSERT INTO runs VALUES ('run-1', 7, 'ready')")
  } finally {
    db.close()
  }
  return { kind: 'sqlite', path, table: 'runs', where: { id: 'run-1' }, expected: { revision: 7, state: 'ready' } }
}

const action = (id, before, after, kind = 'action', code) => ({
  id, before, after, kind, outcome: code ? 'failed' : 'succeeded', ...(code && { code }),
})

test('verified timing requires successful independent SQLite and workspace reads', async t => {
  const out = await isolated(t)
  let beganCheckAt
  const { report } = await runSuite(out, [{
    id: 'readback-test',
    async run(context) {
      const start = performance.now()
      const file = await resultFile(context)
      const sqlite = sqliteResult(context)
      beganCheckAt = performance.now() - start
      await context.verifyResult([file, sqlite])
      await context.verifyResult([sqlite])
    },
  }])
  const [run] = report.runs
  assert.equal(run.status, 'passed')
  assert.equal(run.error, null)
  assert.equal(run.readbacks.length, 2)
  assert.deepEqual(run.readbacks[0].checks, [
    { kind: 'workspace-file', path: 'result.txt' }, { kind: 'sqlite', path: 'workflow.sqlite' },
  ])
  assert(run.readbacks[0].elapsedMs >= beganCheckAt)
  assert(run.readbacks[1].elapsedMs >= run.readbacks[0].elapsedMs)
  assert.equal(run.timeToFirstValidResultMs, run.readbacks[0].elapsedMs)
  assert.deepEqual(run.billing, { mode: 'offline-replay', realCostUsd: 0, requests: 0 })
  assert.deepEqual(validatePersonaReport(JSON.parse(await readFile(join(out, 'summary.json'), 'utf8'))), report)
})

test('missing, failed and incomplete reads cannot mark a persona passed', async t => {
  const out = await isolated(t)
  const { report } = await runSuite(out, [
    { id: 'missing-readback', run() { return { passed: true, elapsedMs: 1 } } },
    { id: 'wrong-sqlite-row', async run(context) {
      const sqlite = sqliteResult(context)
      await assert.rejects(context.verifyResult([{ ...sqlite, expected: { revision: 4 } }]), /READBACK_SQLITE_RESULT/u)
      await context.verifyResult([sqlite])
    } },
    { id: 'invalid-artifact-metadata', async run(context) {
      const file = await resultFile(context, 'not a geospatial artifact')
      await assert.rejects(context.verifyResult([{ ...file, kind: 'artifact', sha256: 'bad' }]), /READBACK_ARTIFACT_SPEC/u)
    } },
    { id: 'wrong-workspace-digest', async run(context) {
      const file = await resultFile(context)
      await context.verifyResult([file])
      await assert.rejects(context.verifyResult([{ ...file, sha256: sha('other output\n') }]), /READBACK_FILE_DIGEST/u)
    } },
    { id: 'unawaited-readback', async run(context) {
      const file = await resultFile(context)
      void context.verifyResult([file])
    } },
  ])
  assert.deepEqual(report.runs.map(run => run.error), [
    'READBACK_REQUIRED', 'READBACK_SQLITE_RESULT', 'READBACK_ARTIFACT_SPEC', 'READBACK_FILE_DIGEST', 'PERSONA_UNAWAITED_EVIDENCE',
  ])
  for (const run of report.runs) {
    assert.equal(run.status, 'failed')
    assert.equal(run.timeToFirstValidResultMs, null)
  }
  assert.equal(report.runs[1].readbacks[1].errorCode, null)
  assert.equal(report.runs[3].readbacks[0].errorCode, null)
  assert.equal(report.runs[4].readbacks[0].errorCode, 'READBACK_INCOMPLETE')
})

test('a driver failure cancels and settles the interaction before reporting', async t => {
  const out = await isolated(t)
  const ready = Promise.withResolvers()
  let stopped = false
  const { report } = await runSuite(out, [{
    id: 'interrupted',
    async run({ signal }) {
      const cancellation = once(signal, 'abort')
      ready.resolve()
      await cancellation
      stopped = true
      signal.throwIfAborted()
    },
  }], {
    async drive(_context, _setup, interact) {
      void interact({})
      await ready.promise
      throw new Error('WEB_DRIVER_FAILED')
    },
  })
  assert.equal(stopped, true)
  assert.equal(report.runs[0].error, 'WEB_DRIVER_FAILED')
  assert.equal(report.runs[0].timeToFirstValidResultMs, null)
})

test('continuations and BUSY retries have their own counters and identical cycles are recorded', async t => {
  const out = await isolated(t)
  const { report } = await runSuite(out, [{
    id: 'retries',
    async run(context) {
      for (const event of [
        action('import', 'empty', 'empty', 'action', 'IMPORT_FAILED'),
        action('import', 'empty', 'imported', 'retry'),
        action('preview', 'imported', 'imported', 'continuation', 'BUSY'),
        action('preview', 'imported', 'imported', 'busy-auto-retry', 'BUSY'),
        action('preview', 'imported', 'previewed', 'busy-auto-retry'),
        action('open', 'previewed', 'panel'),
        action('close', 'panel', 'previewed'),
        action('open', 'previewed', 'panel'),
        action('close', 'panel', 'previewed'),
        action('refresh', 'previewed', 'previewed'),
        action('refresh', 'previewed', 'previewed'),
        action('refresh', 'previewed', 'updated'),
      ]) context.recordAction(event)
      assert.throws(() => context.recordAction(action('refresh', 'updated', 'updated', 'retry')), /RETRY_WITHOUT_FAILURE/u)
      assert.throws(() => context.recordAction(action('preview', 'updated', 'updated', 'busy-auto-retry')), /AUTO_RETRY_WITHOUT_BUSY/u)
      await context.verifyResult([await resultFile(context)])
    },
  }])
  const [run] = report.runs
  assert.equal(run.failedActionRetries, 1)
  assert.equal(run.normalContinuations, 1)
  assert.equal(run.busyAutoRetries, 2)
  assert.equal(run.noProgressLoops, 2)
  assert.deepEqual(run.loops, [
    { actionIds: ['open', 'close'], state: 'previewed', endingAction: 7 },
    { actionIds: ['refresh'], state: 'previewed', endingAction: 9 },
  ])
})

test('approval, billing and friction evidence appear in the dual-viewport review', async t => {
  const out = await isolated(t)
  const rankedIssue = { key: 'missing-layer-hint', kind: 'missing-hint', severity: 'major', step: 'Layer picker', message: 'No hint for <layer>.' }
  const wall = { key: 'raw-node-evidence', kind: 'raw-json-wall', severity: 'blocking', step: 'Run evidence', message: 'Scrolled through a raw JSON result.' }
  const prepare = ({ mode }) => {
    assert.equal(mode, 'offline')
    return { stageWorkspace: ({ workspace }) => writeFile(join(workspace, 'input.txt'), 'input') }
  }
  const { report } = await runSuite(out, [{
    id: 'review-a', prepare,
    async run(context) {
      assert.equal(await readFile(join(context.workspace, 'input.txt'), 'utf8'), 'input')
      const ui = { id: 'draft', action: 'Publish workflow', outcome: 'pending' }
      context.recordApproval(ui)
      context.recordApproval({ ...ui, outcome: 'rejected' })
      await context.turn('First')
      await context.turn('Continue')
      context.observe(rankedIssue)
      context.observe({ ...wall })
      await context.snap('result')
      await context.verifyResult([await resultFile(context)])
    },
  }, {
    id: 'review-b',
    async run(context) {
      context.observe(rankedIssue)
      context.observe({ key: 'unclear-label', kind: 'ambiguous-copy', severity: 'minor', step: 'Preview', message: 'Label did not name the action.' })
      context.observe({ key: 'preview-error', kind: 'ui-error', severity: 'minor', step: 'Preview', message: 'Preview closed with an error.' })
      await context.verifyResult([await resultFile(context)])
    },
  }], {
    viewport: 'both',
    async drive(context, setup, interact, observeTurn) {
      const workspace = join(context.root, 'work')
      await mkdir(workspace)
      await setup.stageWorkspace?.({ ...context, workspace })
      let turns = 0
      const attempts = [{ requestId: 'request-a' }, { requestId: 'request-b' }]
      const hostApproval = { id: 'approval-1', callId: 'call-1', toolName: 'gis.workflow.approve' }
      await interact({
        snap: name => writeFile(join(context.root, name + '.png'), 'capture fixture'),
        async turn() {
          const observation = { attempts, native: { approvals: [{ ...hostApproval, outcome: 'allowed-once' }] } }
          if (!turns++) observeTurn({ attempts: attempts.slice(0, 1), native: { approvals: [hostApproval] } })
          return observation
        },
      })
    },
  })
  assert.deepEqual(report.runs.map(({ id, viewport }) => [id, viewport]), [
    ['review-a', 'desktop'], ['review-a', 'narrow'], ['review-b', 'desktop'], ['review-b', 'narrow'],
  ])
  const [first, narrow, next] = report.runs
  assert.deepEqual(first.approvals, { count: 2, details: [
    { id: 'draft', action: 'Publish workflow', outcome: 'rejected', source: 'ui' },
    { id: 'approval-1', source: 'host-turn', action: 'gis.workflow.approve', outcome: 'allowed-once' },
  ] })
  assert.deepEqual(first.billing, { mode: 'offline-replay', realCostUsd: 0, requests: 2 })
  assert.deepEqual(narrow.dimensions, { width: 1024, height: 768 })
  assert.deepEqual(next.screenshots, [{ name: 'final', path: 'review-b/desktop/final.png' }])
  assert.deepEqual(report.frictionRankings.slice(0, 2).map(({ key, personas, occurrences }) => [key, personas, occurrences]), [
    ['raw-node-evidence', ['review-a'], 2], ['missing-layer-hint', ['review-a', 'review-b'], 4],
  ])
  const markdown = await readFile(join(out, 'human-review-checklist.md'), 'utf8')
  assert.match(markdown, /1440×900/u)
  assert.match(markdown, /1024×768/u)
  assert.match(markdown, /\[result\]\(review-a\/narrow\/result\.png\)/u)
  assert.match(markdown, /First verified result/u)
  assert.match(markdown, /Layer picker.*&#60;layer&#62;/u)
  assert.match(markdown, /Decision \(accept, revise, or retest\)/u)
})

test('validator rejects inconsistent evidence and the CLI compares matched runs', async t => {
  const root = await isolated(t)
  const finding = { key: 'missing-hint', kind: 'missing-hint', severity: 'minor', step: 'Open', message: 'No hint.' }
  const before = await runSuite(join(root, 'before'), [{
    id: 'comparable',
    run(context) {
      context.recordAction(action('open', 'empty', 'empty', 'action', 'OPEN_FAILED'))
      context.recordAction(action('open', 'empty', 'loaded', 'retry'))
      context.observe(finding)
    },
  }, { id: 'removed', run() {} }])
  const after = await runSuite(join(root, 'after'), [{
    id: 'comparable',
    async run(context) { await context.verifyResult([await resultFile(context)]) },
  }, { id: 'added', run() {} }])
  for (const [edit, reason] of [
    [report => { report.runs[0].billing.realCostUsd = 1 }, /REPORT_BILLING/u],
    [report => { report.runs[0].approvals.count = 8 }, /REPORT_APPROVALS/u],
    [report => { report.runs[0].failedActionRetries = 12 }, /REPORT_ACTION_METRICS/u],
    [report => { report.runs[0].readbacks = [] }, /REPORT_VALID_RESULT/u],
    [report => { report.runs[0].screenshots = [{ name: 'outside', path: '../outside.png' }] }, /REPORT_SCREENSHOTS/u],
    [report => { report.frictionRankings = [{ rank: 1 }] }, /REPORT_FRICTION_RANKING/u],
    [report => { report.runs.push(report.runs[0]) }, /REPORT_DUPLICATE_RUN/u],
  ]) {
    const invalid = structuredClone(after.report)
    edit(invalid)
    assert.throws(() => validatePersonaReport(invalid), reason)
  }
  const live = structuredClone(after.report)
  live.mode = 'live'
  for (const run of live.runs) run.billing.mode = 'live-api'
  assert.throws(() => comparePersonaReports(before.report, live), /REPORT_MODE_MISMATCH/u)
  const comparison = comparePersonaReports(before.report, after.report)
  assert.deepEqual(comparison.added, ['added/desktop'])
  assert.deepEqual(comparison.removed, ['removed/desktop'])
  assert.equal(comparison.runs[0].beforeStatus, 'failed')
  assert.equal(comparison.runs[0].afterStatus, 'passed')
  assert.equal(comparison.runs[0].delta.timeToFirstValidResultMs, null)
  assert.equal(comparison.runs[0].delta.failedActionRetries, -1)
  assert.equal(comparison.friction[0].occurrencesDelta, -1)
  const faster = structuredClone(after.report)
  const timing = faster.runs[0].timeToFirstValidResultMs + 16
  faster.runs[0].timeToFirstValidResultMs = timing
  faster.runs[0].readbacks[0].elapsedMs = timing
  assert.equal(comparePersonaReports(faster, after.report).runs[0].delta.timeToFirstValidResultMs, -16)

  const beforePath = join(before.out, 'summary.json'), afterPath = join(after.out, 'summary.json')
  const call = (...args) => exec(process.execPath, ['--import', 'tsx/esm', cli, ...args])
  assert.match((await call('--validate-report', afterPath)).stdout, /Valid persona report \(2 runs\)/u)
  assert.deepEqual(JSON.parse((await call('--compare', beforePath, afterPath)).stdout), comparison)
  const invalid = join(root, 'invalid.json')
  await writeFile(invalid, JSON.stringify({ ...after.report, schemaVersion: 0 }))
  await assert.rejects(call('--validate-report', invalid), error => error.code === 1 && /PERSONA_REPORT/u.test(error.stderr))
})

test('direct persona definitions enforce the default-export contract', async () => {
  const run = () => {}
  assert.deepEqual(validatePersona({ id: 'custom', run }), { id: 'custom', run })
  assert.throws(() => validatePersona({ id: '../outside', run }), /PERSONA_DEFINITION/u)
  assert.throws(() => validatePersona({ id: 'custom', run }, 'novice-student'), /PERSONA_DEFINITION/u)
  assert.throws(() => validatePersona({ id: 'custom', run, prepare: {} }), /PERSONA_DEFINITION/u)
  assert.throws(() => validatePersona({ id: 'custom', run, execute: run }), /PERSONA_DEFINITION/u)
  await assert.rejects(loadPersona('../outside'), /PERSONA_ID/u)
})

test('all four persona modules export matching definitions', async t => {
  const files = (await readdir(personasDir)).filter(name => name.endsWith('.mjs'))
  assert.equal(PERSONA_IDS.length, 4)
  assert.deepEqual(files.sort(), PERSONA_IDS.map(id => id + '.mjs').sort())
  for (const id of PERSONA_IDS) {
    await t.test(id, async () => {
      const definition = await loadPersona(id)
      assert.equal(definition.id, id)
    })
  }
})

test('pipeline prompts name the actual buffer output for production, overlay and delivery', async () => {
  const pipeline = await loadPersona('e2e-pipeline')
  const { replay: { turns: [, buffer, map, delivery] } } = await pipeline.prepare({ mode: 'live' })
  const [call] = buffer.replies[0].toolCalls
  assert.equal(call.name, 'vector.buffer')
  assert.equal(call.input.output, 'creek-access-buffers.gpkg')
  for (const { prompt } of [buffer, map, delivery]) {
    assert(prompt.includes(call.input.output))
    assert(!prompt.includes(call.name))
  }
})

test('Python input staging excludes ambient credentials and unrelated environment variables', async t => {
  const workspace = await isolated(t)
  const personas = await Promise.all(['e2e-pipeline', 'research-scientist'].map(loadPersona))
  t.mock.property(process, 'env', { API_KEY: 'canary', GIS_LAUNCHER_ENV_FILE: 'canary', UNRELATED: 'canary' })
  const intercepted = new Error('STAGING_INTERCEPTED')
  const spawn = t.mock.method(childProcess.ChildProcess.prototype, 'spawn', () => { throw intercepted })
  for (const persona of personas) {
    const setup = await persona.prepare({ mode: 'live' })
    await assert.rejects(setup.stageWorkspace({ workspace }), intercepted)
    const [options] = spawn.mock.calls.at(-1).arguments
    assert.equal(options.file, '/usr/bin/python3')
    assert.deepEqual(options.envPairs, ['LC_ALL=C.UTF-8'])
  }
  assert.equal(spawn.mock.callCount(), 2)
})

test('pipeline requires the caller to grant live memory access', async t => {
  const pipeline = await loadPersona('e2e-pipeline')
  const { liveArgs } = await pipeline.prepare({ mode: 'live' })
  assert(!liveArgs.includes('--authorize-memory'))
  assert.throws(() => requireMemoryGrant('web', liveOptions(liveArgs)), { code: 'MEMORY_GRANT_REQUIRED' })
  t.mock.property(process, 'env', { GIS_E2E_INPUT_RATE: '1', GIS_E2E_OUTPUT_RATE: '2', GIS_E2E_BUDGET_CAP: '2200000' })
  const { report } = await runPersonaHarness({ out: await isolated(t), mode: 'live', personas: [pipeline] })
  assert.deepEqual(report.runs.map(run => run.error), ['MEMORY_GRANT_REQUIRED'])
})

for (const [reason, exitCode, counters, error] of [
  ['budget refusal', 3, {}, 'BUDGET'],
  ['proxy error', 1, {}, 'HOST_CLEANUP'],
  ['failed settlement', 0, { failed: true }, 'BUDGET'],
  ['pending reservation', 0, { pending: 1 }, 'BUDGET'],
  ['missing ledger', 0, null, 'ENOENT'],
]) {
  test(`live ${reason} stops both viewport and persona scheduling`, async t => {
    const out = await isolated(t)
    const pipeline = await loadPersona('e2e-pipeline')
    const { liveArgs } = await pipeline.prepare({ mode: 'live' })
    t.mock.property(process, 'env', { GIS_E2E_INPUT_RATE: '1', GIS_E2E_OUTPUT_RATE: '2', GIS_E2E_BUDGET_CAP: '2200000' })
    const launches = []
    const fork = t.mock.method(childProcess, 'fork', (_entry, args, { env }) => {
      launches.push({ cap: env.GIS_E2E_BUDGET_CAP, authorized: liveOptions(args.slice(4)).authorizeMemory })
      const child = new EventEmitter()
      child.exitCode = null
      child.signalCode = null
      child.connected = true
      child.send = () => child.emit('exit', exitCode)
      queueMicrotask(() => child.emit('message', { data: {} }))
      return child
    })
    const persona = {
      id: 'partial-spend',
      async prepare({ root }) {
        const usage = { budgetCap: 2200000, committed: 150000, requests: 1, promptTokens: 100000,
          completionTokens: 25000, totalTokens: 125000, failed: false, pending: 0, overruns: 0, ...counters }
        if (counters) await writeFile(join(root, 'ledger.json'), JSON.stringify({ usage }))
        // Close the proxy before any browser or Web Host starts.
        return { liveArgs, web: { maxTurns: 0 } }
      },
      run() {},
    }
    try {
      syncBuiltinESMExports()
      const { report } = await runPersonaHarness({ out, mode: 'live', viewport: 'both', authorizeMemory: true,
        personas: [persona, pipeline] })
      assert.deepEqual(launches, [{ cap: '2200000', authorized: true }])
      assert.deepEqual(report.runs.map(run => [run.id, run.viewport, run.error]), [['partial-spend', 'desktop', error]])
      const [run] = report.runs
      assert.equal(run.status, 'failed')
      assert.equal(run.billing.realCostUsd, exitCode ? 150000 / 1e9 : null)
    } finally {
      fork.mock.restore()
      syncBuiltinESMExports()
    }
  })
}
