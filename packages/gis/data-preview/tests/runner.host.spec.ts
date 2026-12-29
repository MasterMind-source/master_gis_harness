import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SandboxError, withSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { expect, it, onTestFinished, vi } from 'vitest'
import { readPreview } from '../src/preview.ts'
import { previewRunner } from '../src/runner.ts'

vi.mock(import('@deepseek-ai/dsh-gis-sandbox-runner'), async original => ({
  ...await original(), withSandbox: vi.fn(),
}))

it('preserves sandbox and Broker diagnostics through preview reads', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'preview-runner-test-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'data.png')
  await writeFile(path, 'sealed fixture')
  const runner = previewRunner()
  const signal = new AbortController().signal
  const busy = new SandboxError('RESOURCE_BUSY', {
    ok: false, code: 'RESOURCE_BUSY', activeLeases: { reserved: 0, running: 1, quarantined: 0 },
    requested: { cpuThreads: 1, ramMiB: 1024 }, available: { cpuThreads: 1, ramMiB: 128 },
  })
  const sandbox = new SandboxError('CHECK_GIS_HOST_PYTHON', undefined, new Error('Missing interpreter'))
  const ledger = Object.assign(new Error('SQLite failure'), { code: 'ERR_SQLITE_ERROR' })

  for (const error of [busy, sandbox, ledger]) {
    vi.mocked(withSandbox).mockRejectedValueOnce(error).mockRejectedValueOnce(error)
    await expect(runner.run(['dataset', path], { signal, timeoutMs: 1000 })).rejects.toBe(error)
    await expect(readPreview(runner, root, root, 'data.png', signal)).resolves.toEqual({ ok: false, code: error.code })
  }
  expect(SandboxError.isResourceBusy(busy)).toBe(true)
  expect(busy).toMatchObject({ phase: 'admission', retryable: false, denial: { requested: { ramMiB: 1024 } } })
})

it('reports an uncoded runtime failure with its cause', async () => {
  const cause = new Error('Failed to launch preview')
  vi.mocked(withSandbox).mockRejectedValueOnce(cause)
  await expect(previewRunner().run(['thumbnail', 'data.png'], { signal: new AbortController().signal, timeoutMs: 1000 }))
    .rejects.toMatchObject({ code: 'RUNTIME_FAILED', cause })
})

it('distinguishes caller cancellation from the renderer deadline', async () => {
  const caller = new AbortController()
  caller.abort()
  vi.mocked(withSandbox).mockImplementationOnce(async (_spec, signal) => {
    signal.throwIfAborted()
    throw new Error('Expected the caller to have cancelled before admission')
  })
  await expect(previewRunner().run(['thumbnail', 'data.png'], { signal: caller.signal, timeoutMs: 1000 }))
    .rejects.toMatchObject({ code: 'CANCELLED' })

  vi.mocked(withSandbox).mockImplementationOnce((_spec, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => { reject(new SandboxError('CANCELLED')) }, { once: true })
  }))
  await expect(previewRunner().run(['thumbnail', 'data.png'], { signal: new AbortController().signal, timeoutMs: 5 }))
    .rejects.toMatchObject({ code: 'TIMEOUT' })
})
