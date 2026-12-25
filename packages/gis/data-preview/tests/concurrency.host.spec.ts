import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, vi } from 'vitest'
import GisDataPreview from '../src/index.ts'
import { SnapshotCache } from '../src/snapshots.ts'
import { readDataset } from '../src/progressive.ts'
import { previewRunner } from '../src/runner.ts'
import * as renderers from '../src/runner.ts'

const python = process.env.GIS_BACKEND_PYTHON ?? '/usr/bin/python3'
const fixture = JSON.stringify({ type: 'FeatureCollection', features: [
  { type: 'Feature', id: 42, properties: { label: 'preview' }, geometry: { type: 'Point', coordinates: [-75, 40] } },
] })

it('obsoletes a running lane while unrelated requests complete with real GDAL workers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'preview-concurrency-'))
  const ctx = new Context()
  try {
    await mkdir(join(root, 'broker'))
    vi.stubEnv('GIS_RESOURCE_BROKER_DB', join(root, 'broker', 'resources.sqlite'))
    await writeFile(join(root, 'fixture.geojson'), fixture)
    const service = new GisDataPreview(ctx, { workspaceRoot: root, python })
    const scope = { workspaceRoot: root, sessionId: SessionId('preview-test') }
    const signal = new AbortController().signal
    const metadata = await service.inspect(scope, 'fixture.geojson', { kind: 'metadata' }, signal)
    if (!metadata.ok || metadata.value.kind !== 'metadata') throw new Error(JSON.stringify(metadata))
    const revision = metadata.value.revision
    const entered = Promise.withResolvers<undefined>()
    const worker = previewRunner()
    let cancelled = false
    const hook = vi.spyOn(renderers, 'previewRunner').mockReturnValue({
      async run(args, options) {
        const input = args.at(-1)
        if (input === undefined) throw new Error('Dataset request is missing')
        const request = JSON.parse(input) as { requestId?: string }
        if (request.requestId !== 'old') return worker.run(args, options)
        entered.resolve(undefined)
        return new Promise((_, reject) => {
          options.signal.addEventListener('abort', () => {
            cancelled = true
            reject(Object.assign(new Error('Cancelled'), { code: 'CANCELLED' }))
          }, { once: true })
        })
      },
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
      expect(cancelled).toBe(true)
      expect(await latest).toMatchObject({ ok: true, value: { requestId: 'new', renderedFeatures: 1 } })
      expect(await table).toMatchObject({ ok: true, value: { requestId: 'table', totalRows: 1 } })
    } finally { hook.mockRestore() }
  } finally {
    vi.unstubAllEnvs()
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
}, 15000)

it('releases an aborted worker snapshot and removes it after the lease TTL', async () => {
  const root = await mkdtemp(join(tmpdir(), 'preview-ttl-'))
  const ctx = new Context()
  try {
    await mkdir(join(root, 'broker'))
    vi.stubEnv('GIS_RESOURCE_BROKER_DB', join(root, 'broker', 'resources.sqlite'))
    await writeFile(join(root, 'fixture.geojson'), fixture)
    const cache = new SnapshotCache(1024, 20)
    const controller = new AbortController()
    const worker = previewRunner()
    let snapshot: string | undefined
    const result = await readDataset({ async run(args, options) {
      snapshot = args[1]
      const pending = worker.run(args, options)
      controller.abort()
      return pending
    } }, root, root, 'fixture.geojson', { kind: 'metadata' }, controller.signal, cache)
    expect(result).toEqual({ ok: false, code: 'CANCELLED' })
    const released = snapshot
    if (released === undefined) throw new Error('Worker did not receive a snapshot')
    await vi.waitFor(async () => { await expect(access(released)).rejects.toMatchObject({ code: 'ENOENT' }) })
  } finally {
    vi.unstubAllEnvs()
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it('runs four workers, queues 64 additional requests and refuses overflow', async () => {
  const root = await mkdtemp(join(tmpdir(), 'preview-queue-'))
  const ctx = new Context()
  const release = Promise.withResolvers<undefined>()
  const controller = new AbortController()
  const reusable = new AbortController()
  const pending: Promise<unknown>[] = []
  let active = 0
  let peak = 0
  let started = 0
  const hook = vi.spyOn(renderers, 'previewRunner').mockReturnValue({
    async run() {
      started++
      active++
      peak = Math.max(peak, active)
      await release.promise
      active--
      return '{"error":"LIMIT"}'
    },
  })
  try {
    await writeFile(join(root, 'fixture.geojson'), fixture)
    const service = new GisDataPreview(ctx, { workspaceRoot: root, python })
    const scope = { workspaceRoot: root, sessionId: SessionId('preview-queue') }
    const inspect = (signal = AbortSignal.any([controller.signal])) => {
      const request = service.inspect(scope, 'fixture.geojson', { kind: 'metadata' }, signal)
      pending.push(request)
      return request
    }
    const running = Array.from({ length: 4 }, () => inspect())
    await vi.waitFor(() => { expect(started).toBe(4) })
    const queued = Array.from({ length: 63 }, () => inspect())
    const last = inspect(reusable.signal)
    let refused: unknown
    pending.push(service.preview(scope, 'fixture.geojson', controller.signal).then((result) => { refused = result }))
    await vi.waitFor(() => { expect(refused).toEqual({ ok: false, code: 'QUEUE_LIMIT' }) })
    expect(started).toBe(4)

    reusable.abort()
    expect(await last).toEqual({ ok: false, code: 'CANCELLED' })
    queued.push(inspect())
    release.resolve(undefined)
    for (const result of await Promise.all([...running, ...queued])) {
      expect(result).toEqual({ ok: false, code: 'LIMIT' })
    }
    expect(started).toBe(68)
    expect(peak).toBe(4)
  } finally {
    release.resolve(undefined)
    controller.abort()
    reusable.abort()
    await Promise.allSettled(pending)
    hook.mockRestore()
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
