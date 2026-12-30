import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SandboxError } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { algorithmId, backendFiles, digest, nodataPolicy } from '../src/contract.ts'
import { apply } from '../src/index.ts'
import { builtinAssetSnapshotDigest } from '../src/recipes.ts'
import { SagaRunner } from '../src/runner.ts'

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'saga-gis-runner-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspaceRoot = join(root, 'workspace')
  const runs = join(workspaceRoot, 'runs')
  await mkdir(runs, { recursive: true })
  const input = 'input.tif'
  const source = 'Approved test raster'
  const sha256 = digest(source)
  await writeFile(join(workspaceRoot, input), source)
  const config = {
    workspaceRoot, datasets: [{ path: input, sha256, source }],
    backendRoot: join(root, 'runtime'),
    backendHashes: Object.fromEntries(Object.keys(backendFiles).map(name => [name, sha256])),
    maxInputBytes: 1024, maxCells: 1024, timeoutMs: 10_000,
  }
  const session = { id: 'session', header: { cwd: workspaceRoot } }
  const ctx = {
    sessions: { get: () => session },
    sandboxPolicy: { resolve: () => ({ workspaceRoot, mode: 'workspace-write' }) },
    effect: t.mock.fn(),
  }
  const exec = { agent: { id: session.id, session }, callId: 'call', signal: new AbortController().signal }
  const args = { input, outputDir: 'output', algorithmId, radiusCells: 2, nodataPolicy }
  t.mock.method(SagaRunner.prototype, 'verifyInstallation', async () => {})
  const isolate = t.mock.method(SagaRunner.prototype, 'isolate', async () => ({
    code: 0,
    stdout: JSON.stringify({ status: 'ready', saga: '9.8.0', gdal: '3.11.5', usageSha256: sha256 }),
  }))
  const runner = new SagaRunner(ctx, config)
  t.after(() => runner.dispose())
  return { args, config, ctx, exec, isolate, runner, runs }
}

test('unprovisioned terrain recipes identify the missing module before execution', async t => {
  const { args, exec, runner, isolate, runs } = await fixture(t)
  await runner.preflight()
  for (const product of ['slope', 'aspect']) {
    await assert.rejects(runner.execute({ ...args, recipe: 'ta_morphometry:0:' + product,
      assetSnapshotDigest: builtinAssetSnapshotDigest, params: { unit: 0 } }, exec),
    /BACKEND_UNAVAILABLE.*ta_morphometry.*GRASS.*GDAL/u)
  }
  assert.equal(isolate.mock.callCount(), 1)
  assert.deepEqual(await readdir(runs), [])
})

test('the v7 image cannot use a native terrain module pin', async t => {
  const { args, config, exec, runner, isolate } = await fixture(t)
  const prior = process.env.GIS_SANDBOX_MODE
  process.env.GIS_SANDBOX_MODE = 'L1_OCI'
  t.after(() => {
    if (prior === undefined) delete process.env.GIS_SANDBOX_MODE
    else process.env.GIS_SANDBOX_MODE = prior
  })
  config.recipeBackendHashes = { ta_morphometry: 'a'.repeat(64) }
  await runner.preflight()
  await assert.rejects(runner.execute({ ...args, recipe: 'ta_morphometry:0:slope',
    assetSnapshotDigest: builtinAssetSnapshotDigest, params: { unit: 0 } }, exec),
  /BACKEND_UNAVAILABLE.*ta_morphometry.*GRASS.*GDAL/u)
  assert.equal(isolate.mock.callCount(), 1)
})

const denial = {
  ok: false, code: 'RESOURCE_BUSY', reason: 'RAM_HEADROOM',
  activeLeases: { reserved: 0, running: 3, quarantined: 1 },
  requested: { cpuThreads: 2, ramMiB: 4096 },
  available: { cpuThreads: 4, ramMiB: 1024 },
}

test('Broker admission preserves the original denial even if cancellation arrives', async t => {
  const { args, exec, isolate, runner, runs } = await fixture(t)
  await runner.preflight()
  const failure = new SandboxError('RESOURCE_BUSY', denial)
  const controller = new AbortController()
  isolate.mock.mockImplementation(async () => {
    controller.abort()
    throw failure
  })
  await assert.rejects(runner.execute(args, { ...exec, signal: controller.signal }), error => {
    assert.equal(error, failure)
    assert.ok(SandboxError.isResourceBusy(error))
    assert.equal(error.retryable, false)
    assert.equal(error.phase, 'admission')
    assert.deepEqual(error.denial, denial)
    return true
  })
  const [scratch] = isolate.mock.calls.at(-1).arguments
  await assert.rejects(lstat(scratch), { code: 'ENOENT' })
  assert.deepEqual(await readdir(runs), [])
})

test('sandbox and runtime failures retain their codes and causes', async t => {
  const { args, exec, isolate, runner, runs } = await fixture(t)
  await runner.preflight()
  const cause = new Error('Runtime could not start')
  for (const failure of [
    new SandboxError('CONFIG', undefined, cause),
    new SandboxError('PROCESS_FAILED', undefined, cause),
    Object.assign(new Error('Runtime I/O failed', { cause }), { code: 'EIO' }),
  ]) {
    isolate.mock.mockImplementation(async () => { throw failure })
    await assert.rejects(runner.execute(args, exec), error => error === failure)
  }
  assert.deepEqual(await readdir(runs), [])
})

test('failed startup preflight surfaces its cause before tool registration', async t => {
  const { config, ctx, isolate } = await fixture(t)
  for (const failure of [
    new SandboxError('RESOURCE_BUSY', denial),
    new Error('Startup probe failed'),
  ]) {
    isolate.mock.mockImplementation(async () => { throw failure })
    await assert.rejects(apply(ctx, config), error => error === failure)
  }
  isolate.mock.mockImplementation(async () => ({ code: 0, stdout: 'invalid probe reply' }))
  await assert.rejects(apply(ctx, config), { code: 'BACKEND_UNAVAILABLE' })
  assert.equal(ctx.effect.mock.callCount(), 0)
})

test('worker QC refusals and invalid replies report output QC failure', async t => {
  const { args, exec, isolate, runner, runs } = await fixture(t)
  await runner.preflight()
  for (const stdout of ['{"status":"error","code":"OUTPUT_QC_FAILED"}', 'invalid worker reply']) {
    isolate.mock.mockImplementation(async () => ({ code: 0, stdout }))
    await assert.rejects(runner.execute(args, exec), { code: 'OUTPUT_QC_FAILED' })
  }
  assert.deepEqual(await readdir(runs), [])
})
