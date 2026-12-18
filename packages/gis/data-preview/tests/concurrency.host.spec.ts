import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, vi } from 'vitest'
import GisDataPreview from '../src/index.ts'
import { SnapshotCache } from '../src/snapshots.ts'
import { readDataset } from '../src/progressive.ts'
import { previewRunner } from '../src/runner.ts'

const python = process.env.GIS_BACKEND_PYTHON ?? '/usr/bin/python3'
const fixture = JSON.stringify({ type: 'FeatureCollection', features: [
  { type: 'Feature', id: 42, properties: { label: 'preview' }, geometry: { type: 'Point', coordinates: [-75, 40] } },
] })

it('obsoletes a running lane while unrelated requests complete with real GDAL workers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'preview-concurrency-'))
  const ctx = new Context()
  try {
    await ctx.plugin(LocalSubprocessRuntime)
    await writeFile(join(root, 'fixture.geojson'), fixture)
    const service = new GisDataPreview(ctx, { workspaceRoot: root, python })
    const scope = { workspaceRoot: root, sessionId: SessionId('preview-test') }
    const signal = new AbortController().signal
    const metadata = await service.inspect(scope, 'fixture.geojson', { kind: 'metadata' }, signal)
    if (!metadata.ok || metadata.value.kind !== 'metadata') throw new Error(JSON.stringify(metadata))
    const revision = metadata.value.revision
    const entered = Promise.withResolvers<undefined>()
    let delayed: ReturnType<typeof ctx.subprocess.spawn> | undefined
    const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
    const hook = vi.spyOn(ctx.subprocess, 'spawn').mockImplementation((spec) => {
      const request = JSON.parse(spec.argv.at(-1)!) as { requestId?: string }
      if (request.requestId !== 'old') return spawn(spec)
      const argv = [...spec.argv]
      if (argv[3] === undefined) throw new Error('Expected the Python program in argv')
      argv[3] = 'import time; time.sleep(30)\n' + argv[3]
      delayed = spawn({ ...spec, argv })
      entered.resolve(undefined)
      return delayed
    })
    try {
      const old = service.inspect(scope, 'fixture.geojson', {
        kind: 'vector-viewport', revision, layer: 0, window: null, requestId: 'old',
      }, signal)
      await entered.promise
      const latest = service.inspect(scope, 'fixture.geojson', {
        kind: 'vector-viewport', revision, layer: 0, window: null, requestId: 'new',
      }, signal)
      const table = service.inspect(scope, 'fixture.geojson', {
        kind: 'vector-attributes', revision, layer: 0, offset: 0, requestId: 'table',
      }, signal)
      expect(await old).toEqual({ ok: false, code: 'STALE' })
      expect(await delayed?.waitForExit()).toBe(true)
      expect(await latest).toMatchObject({ ok: true, value: { requestId: 'new', renderedFeatures: 1 } })
      expect(await table).toMatchObject({ ok: true, value: { requestId: 'table', totalRows: 1 } })
    } finally { hook.mockRestore() }
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
}, 15000)

it('releases an aborted worker snapshot and removes it after the lease TTL', async () => {
  const root = await mkdtemp(join(tmpdir(), 'preview-ttl-'))
  const ctx = new Context()
  try {
    await ctx.plugin(LocalSubprocessRuntime)
    await writeFile(join(root, 'fixture.geojson'), fixture)
    const cache = new SnapshotCache(1024, 20)
    const controller = new AbortController()
    const worker = previewRunner(ctx.subprocess, python, root)
    let snapshot: string | undefined
    const result = await readDataset({ async run(args, options) {
      snapshot = args[3]!
      const pending = worker.run(['-I', '-c', 'import time; time.sleep(30)'], options)
      controller.abort()
      return pending
    } }, root, root, 'fixture.geojson', { kind: 'metadata' }, controller.signal, cache)
    expect(result).toEqual({ ok: false, code: 'CANCELLED' })
    expect(snapshot).toBeDefined()
    await vi.waitFor(async () => { await expect(access(snapshot!)).rejects.toMatchObject({ code: 'ENOENT' }) })
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
