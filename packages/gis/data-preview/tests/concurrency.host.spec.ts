import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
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
        const request = JSON.parse(args.at(-1)!) as { requestId?: string }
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
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
}, 15000)

it('releases an aborted worker snapshot and removes it after the lease TTL', async () => {
  const root = await mkdtemp(join(tmpdir(), 'preview-ttl-'))
  const ctx = new Context()
  try {
    await writeFile(join(root, 'fixture.geojson'), fixture)
    const cache = new SnapshotCache(1024, 20)
    const controller = new AbortController()
    const worker = previewRunner()
    let snapshot: string | undefined
    const result = await readDataset({ async run(args, options) {
      snapshot = args[1]!
      const pending = worker.run(args, options)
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
