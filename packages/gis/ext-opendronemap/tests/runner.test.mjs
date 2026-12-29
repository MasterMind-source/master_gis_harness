import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock, test } from 'node:test'
import { SandboxError, pinnedPath } from '../../sandbox-runner/src/index.ts'

const runStaged = mock.fn()
mock.module(new URL('../../sandbox-runner/src/index.ts', import.meta.url), {
  namedExports: { SandboxError, pinnedPath, runStaged, usesOci: () => true, publishArtifacts: () => assert.fail('Unexpected publication') },
})
const { DatasetRunner } = await import('../src/runner.ts')

test('ODM preserves Broker, sandbox and runtime failures and discards private staging', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'odm-runner-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspaceRoot = join(root, 'workspace')
  await mkdir(join(workspaceRoot, 'runs'), { recursive: true })
  await mkdir(join(workspaceRoot, 'assets'))
  const images = []
  for (const name of ['first', 'second', 'third']) {
    const path = `assets/${name}.jpg`
    await writeFile(join(workspaceRoot, path), name)
    images.push({ path, sha256: createHash('sha256').update(name).digest('hex') })
  }
  const session = { id: 'session', header: { cwd: workspaceRoot } }
  const exec = { agent: { id: session.id, session }, callId: 'call', signal: new AbortController().signal }
  const ctx = { sandboxPolicy: { resolve: () => ({ workspaceRoot, mode: 'workspace-write' }) }, sessions: { get: () => session } }
  const runner = new DatasetRunner(ctx, {
    workspaceRoot, runtimeRoot: join(root, 'runtime'), timeoutMs: 5000,
    datasets: [{ id: 'approved', source: 'fixture', license: 'CC0', images }],
  })
  const busy = new SandboxError('RESOURCE_BUSY', {
    ok: false, code: 'RESOURCE_BUSY', activeLeases: { reserved: 0, running: 1, quarantined: 0 },
    requested: { cpuThreads: 1, ramMiB: 512 }, available: { cpuThreads: 1, ramMiB: 128 },
  })
  const args = { dataset_ref: 'approved', output_name: 'dataset' }

  for (const failure of [busy, new SandboxError('WORKER_FAILED'), new Error('runtime unavailable')]) {
    let stageRoot
    runStaged.mock.mockImplementation(async ({ root }) => { stageRoot = root; throw failure })
    await assert.rejects(runner.execute(args, exec), error => error === failure)
    await assert.rejects(readdir(stageRoot), { code: 'ENOENT' })
  }
  assert.ok(SandboxError.isResourceBusy(busy))
  assert.equal(busy.retryable, false)

  runStaged.mock.mockImplementation(async () => '{')
  await assert.rejects(runner.execute(args, exec), { code: 'QC_FAILED' })
  const controller = new AbortController()
  runStaged.mock.mockImplementation(async () => {
    controller.abort()
    throw new SandboxError('CANCELLED')
  })
  await assert.rejects(runner.execute(args, { ...exec, signal: controller.signal }), { code: 'CANCELLED' })
  assert.deepEqual(await readdir(join(workspaceRoot, 'runs')), [])
})
