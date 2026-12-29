import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock, test } from 'node:test'
import { SandboxError } from '../../sandbox-runner/src/index.ts'

const withSandbox = mock.fn()
const publishArtifacts = mock.fn()
mock.module(new URL('../../sandbox-runner/src/index.ts', import.meta.url), {
  namedExports: { SandboxError, withSandbox, publishArtifacts },
})
const { PostgisRunner } = await import('../src/runner.ts')

const busy = new SandboxError('RESOURCE_BUSY', {
  ok: false, code: 'RESOURCE_BUSY', activeLeases: { reserved: 1, running: 0, quarantined: 0 },
  requested: { cpuThreads: 1, ramMiB: 512 }, available: { cpuThreads: 1, ramMiB: 128 },
})
const digest = 'a'.repeat(64)
const args = { queryId: 'points_within_radius_v1', datasetRef: 'approved', srid: 26918,
  center: [100010, 20], radiusM: 10, limit: 2, output: 'matches' }

async function fixture(t) {
  const workspaceRoot = await mkdtemp(join(await realpath(tmpdir()), 'postgis-runner-test-'))
  t.after(() => rm(workspaceRoot, { recursive: true, force: true }))
  await mkdir(join(workspaceRoot, 'runs'))
  const session = { id: 'session', header: { cwd: workspaceRoot } }
  const exec = { agent: { id: session.id, session }, callId: 'call', signal: new AbortController().signal }
  const ctx = { sandboxPolicy: { resolve: () => ({ workspaceRoot, mode: 'workspace-write' }) }, sessions: { get: () => session } }
  const runner = new PostgisRunner(ctx, { workspaceRoot, socketPath: `container:${digest}/.s.PGSQL.5432`,
    connectionRef: 'local', datasetRef: args.datasetRef, datasetRevision: 'v1', datasetSha256: digest, relationOid: 1, timeoutMs: 5000 })
  const query = mock.fn(async () => ({ status: 'ok', ids: ['1'], checkedPoints: 1, truncated: false }))
  const admit = async (_spec, _signal, inspect) => {
    const job = await mkdtemp(join(workspaceRoot, 'job-'))
    const input = join(job, 'input')
    await mkdir(input)
    await mkdir(join(job, 'app'))
    let mode
    return inspect({ input, prepare: async (_file, text) => { mode = JSON.parse(text).mode }, run: async () => {
      const reply = mode === 'probe'
        ? { status: 'ready', backend: { postgres: 180006, postgis: '3.6.4', driver: '3.2.13', libpq: 180000 }, templateHash: digest }
        : await query()
      return { stdout: JSON.stringify(reply) }
    } })
  }
  withSandbox.mock.mockImplementation(admit)
  publishArtifacts.mock.mockImplementation(async () => assert.fail('Unexpected publication'))
  return { runner, exec, query, admit, workspaceRoot }
}

test('PostGIS retains preflight and query admission refusals without locking the runner', async t => {
  const { runner, exec, query, admit } = await fixture(t)
  const refuse = async () => { throw busy }
  withSandbox.mock.mockImplementation(refuse)
  await assert.rejects(runner.preflight(), error => error === busy && SandboxError.isResourceBusy(error))
  assert.equal(busy.retryable, false)
  withSandbox.mock.mockImplementation(admit)
  await runner.preflight()

  withSandbox.mock.mockImplementation(refuse)
  await assert.rejects(runner.execute(args, exec), error => error === busy)
  assert.equal(query.mock.callCount(), 0)
  withSandbox.mock.mockImplementation(admit)
  publishArtifacts.mock.mockImplementation(async () => {})
  assert.deepEqual((await runner.execute(args, exec)).matchedIds, ['1'])
  assert.equal(query.mock.callCount(), 1)
})

test('PostGIS reports publication refusal after confirmed query settlement', async t => {
  const { runner, exec, query, workspaceRoot } = await fixture(t)
  await runner.preflight()
  for (const failure of [busy, new SandboxError('PATH_CHANGED'), new Error('runtime unavailable')]) {
    publishArtifacts.mock.mockImplementation(async () => { throw failure })
    await assert.rejects(runner.execute(args, exec), { code: 'PUBLICATION_FAILED', retryable: false, cause: failure })
  }
  assert.equal(query.mock.callCount(), 3)
  assert.deepEqual(await readdir(join(workspaceRoot, 'runs')), [])
})

test('PostGIS locks on a bare busy code without proof of admission refusal', async t => {
  const { runner, exec, query } = await fixture(t)
  await runner.preflight()
  withSandbox.mock.mockImplementation(async () => { throw new SandboxError('RESOURCE_BUSY') })
  await assert.rejects(runner.execute(args, exec), { code: 'REMOTE_STATE_UNKNOWN' })
  await assert.rejects(runner.execute(args, exec), { code: 'RECOVERY_REQUIRED' })
  assert.equal(query.mock.callCount(), 0)
})

for (const [name, attempt] of [
  ['worker reports unknown state', async () => ({ status: 'error', code: 'REMOTE_STATE_UNKNOWN' })],
  ['worker execution throws', async () => { throw new SandboxError('WORKER_FAILED') }],
  ['busy error appears after execution starts', async () => { throw busy }],
]) {
  test(`PostGIS locks when ${name}`, async t => {
    const { runner, exec, query } = await fixture(t)
    await runner.preflight()
    query.mock.mockImplementation(attempt)
    await assert.rejects(runner.execute(args, exec), { code: 'REMOTE_STATE_UNKNOWN' })
    await assert.rejects(runner.execute(args, exec), { code: 'RECOVERY_REQUIRED' })
    assert.equal(query.mock.callCount(), 1)
  })
}
