import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { SandboxError } from '../../sandbox-runner/src/index.ts'

const withSandbox = mock.fn()
mock.module(new URL('../../sandbox-runner/src/index.ts', import.meta.url), { namedExports: { SandboxError, withSandbox } })
const { PdalRunner } = await import('../src/runner.ts')

const workspaceRoot = '/workspace'
const session = { id: 'session', header: { cwd: workspaceRoot } }
const exec = { agent: { id: session.id, session }, callId: 'call', signal: new AbortController().signal }
const ctx = { sandboxPolicy: { resolve: () => ({ workspaceRoot, mode: 'workspace-write' }) }, sessions: { get: () => session } }
const sha256 = 'a'.repeat(64)
const runner = () => new PdalRunner(ctx, {
  workspaceRoot, datasets: [{ path: 'points.las', sha256, source: 'fixture' }], binarySha256: sha256, librarySha256: sha256,
  maxInputBytes: 1024, maxPoints: 10, timeoutMs: 5000,
})
const args = { recipeId: 'las_xyz_stats_v1', input: 'points.las', output: 'points' }
const busy = new SandboxError('RESOURCE_BUSY', {
  ok: false, code: 'RESOURCE_BUSY', activeLeases: { reserved: 1, running: 0, quarantined: 0 },
  requested: { cpuThreads: 1, ramMiB: 512 }, available: { cpuThreads: 1, ramMiB: 128 },
})

test('preflight and statistics preserve Broker, sandbox and runtime failures', async () => {
  const pdal = runner()
  for (const failure of [busy, new SandboxError('WORKER_FAILED'), new Error('runtime unavailable')]) {
    withSandbox.mock.mockImplementation(async () => { throw failure })
    await assert.rejects(pdal.preflight(), error => error === failure)
    await assert.rejects(pdal.execute(args, exec), error => error === failure)
  }
  assert.ok(SandboxError.isResourceBusy(busy))
  assert.equal(busy.retryable, false)
})

test('a malformed preflight reply reports backend unavailability', async () => {
  withSandbox.mock.mockImplementation(async (_spec, _signal, inspect) => inspect({ run: async () => ({ stdout: '{' }) }))
  await assert.rejects(runner().preflight(), { code: 'BACKEND_UNAVAILABLE' })
})

test('an uncertain sandbox outcome is reported and blocks later calls', async () => {
  const pdal = runner()
  const unknown = new SandboxError('OUTCOME_UNKNOWN')
  withSandbox.mock.mockImplementation(async () => { throw unknown })
  await assert.rejects(pdal.execute(args, exec), error => error === unknown)
  await assert.rejects(pdal.execute(args, exec), { code: 'RECOVERY_REQUIRED' })
})
