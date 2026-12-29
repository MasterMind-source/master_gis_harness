import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock, test } from 'node:test'
import { SandboxError, pinnedPath } from '../../sandbox-runner/src/index.ts'
import { bboxCrs, digest, profileRef } from '../src/contract.ts'

const runStaged = mock.fn()
const submitSubset = mock.fn(async () => Buffer.from('remote raster'))
mock.module(new URL('../../sandbox-runner/src/index.ts', import.meta.url), {
  namedExports: { SandboxError, pinnedPath, runStaged, publishArtifacts: () => assert.fail('Unexpected publication') },
})
mock.module(new URL('../src/transport.ts', import.meta.url), {
  namedExports: { submitSubset, verifyEndpoint: async () => {}, validatedPort: () => 18443, maxTiffBytes: 2_097_152 },
})
const { OgcRunner } = await import('../src/runner.ts')

test('OGC keeps approval unused on planning refusal and consumed on readback refusal', { skip: process.platform !== 'linux' }, async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'ogc-runner-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspaceRoot = join(root, 'workspace')
  const approvalRoot = join(root, 'approvals')
  const sourcePath = join(root, 'source.tif')
  const caPath = join(root, 'ca.pem')
  await mkdir(join(workspaceRoot, 'runs'), { recursive: true })
  await mkdir(approvalRoot)
  await writeFile(sourcePath, 'reference raster')
  await writeFile(caPath, 'certificate fixture')
  const session = { id: 'session', header: { cwd: workspaceRoot } }
  const exec = { agent: { id: session.id, session }, callId: 'call', signal: new AbortController().signal }
  const ctx = { sandboxPolicy: { resolve: () => ({ workspaceRoot, mode: 'workspace-write' }) },
    sessions: { get: () => session, flush: async () => {} } }
  const bbox = [-1, -1, 1, 1]
  const args = { endpointRef: 'local', profileRef, schemaRevision: 'v1', inputs: { assetRef: 'raster', bbox, bboxCrs },
    approvalRef: 'grant', mode: 'sync', outputDir: 'subset' }
  const config = { origin: 'https://127.0.0.1:18443', workspaceRoot, approvalRoot, sourcePath, caPath, timeoutMs: 5000,
    endpointRef: args.endpointRef, assetRef: args.inputs.assetRef, schemaRevision: args.schemaRevision, sourceRevision: 'v1',
    sourceSha256: digest('reference raster'), caSha256: digest('certificate fixture'),
    openapiSha256: 'a'.repeat(64), conformanceSha256: 'b'.repeat(64), descriptionSha256: 'c'.repeat(64),
    approvals: [{ ref: args.approvalRef, sessionId: session.id, bbox, outputDir: args.outputDir,
      expiresAt: new Date(Date.now() + 60_000).toISOString() }] }
  const busy = new SandboxError('RESOURCE_BUSY', {
    ok: false, code: 'RESOURCE_BUSY', activeLeases: { reserved: 0, running: 1, quarantined: 0 },
    requested: { cpuThreads: 1, ramMiB: 512 }, available: { cpuThreads: 1, ramMiB: 128 },
  })
  const runner = new OgcRunner(ctx, config)
  await runner.preflight()
  for (const failure of [busy, new SandboxError('WORKER_FAILED'), new Error('runtime unavailable')]) {
    runStaged.mock.mockImplementation(async () => { throw failure })
    await assert.rejects(runner.execute(args, exec), error => error === failure)
  }
  runStaged.mock.mockImplementation(async () => '{')
  await assert.rejects(runner.execute(args, exec), { code: 'QC_FAILED' })
  assert.equal(submitSubset.mock.callCount(), 0)
  assert.deepEqual(await readdir(approvalRoot), [])

  const grid = JSON.stringify({ status: 'PASS', width: 1, height: 1, pixelCount: 1, transform: [0, 1, 0, 0, 0, -1], unit: 'm' })
  runStaged.mock.mockImplementation(async ({ args: [phase] }) => {
    if (phase === 'verify') throw busy
    return grid
  })
  await assert.rejects(runner.execute(args, exec), error => error === busy && SandboxError.isResourceBusy(error))
  assert.equal(busy.retryable, false)
  assert.equal(submitSubset.mock.callCount(), 1)
  assert.equal((await readdir(approvalRoot)).length, 1)
  assert.deepEqual(await readdir(join(workspaceRoot, 'runs')), [])

  const restarted = new OgcRunner(ctx, config)
  await restarted.preflight()
  await assert.rejects(restarted.execute(args, exec), { code: 'APPROVAL_CONSUMED' })
  assert.equal(submitSubset.mock.callCount(), 1)
})
