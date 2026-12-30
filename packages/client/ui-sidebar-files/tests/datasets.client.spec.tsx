// @vitest-environment jsdom
/** Workspace listing, authenticated metadata reads and raw-file access in the same pane. */
import { act, cleanup, fireEvent, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { DatasetLayer, DatasetPreviewResult } from '@deepseek-ai/dsh-gis-data-preview/types'
import { fileAddressFor } from '@deepseek-ai/dsh-util-workspace-path'
import { datasetReader, type ReadLayers } from '../src/client/dataset-reader.ts'
import { zh } from '../src/client/locales.ts'
import { mountBody, ROOT, SESSION } from './mount.client.tsx'

afterEach(cleanup)

const path = ROOT + '/city.gpkg'
const names = ['roads.DBF', 'roads.shx', 'roads.PrJ', 'roads.cpg']
const station: DatasetLayer = {
  name: 'Stations', crs: 'EPSG:4326', geometry: 'Point', crsKnown: true, featureCount: 0, indexed: true,
  units: { kind: 'geographic' }, comparable: true,
  bounds: { west: 1, south: 2, east: 3, north: 4 },
}
const stream = { ...station, name: 'Streams', geometry: 'LineString', featureCount: null, bounds: null }

function metadata(layers: DatasetLayer[], totalLayers = layers.length): DatasetPreviewResult {
  return { ok: true, value: {
    kind: 'metadata', schemaVersion: 2, sha256: 'abc', scienceStatus: 'UNKNOWN',
    source: { sessionId: SESSION, callId: null, qc: null, recordedHash: null, verified: false },
    name: 'city.gpkg', bytes: 90, revision: 'rev', format: 'GPKG', layers, totalLayers, raster: null,
  } }
}

async function listed(readLayers?: ReadLayers) {
  const mounted = mountBody(ROOT, readLayers ? { readLayers } : {})
  const { script } = mounted
  await act(() => script.watches.ready(ROOT))
  await act(() => script.settle({ ok: true, value: {
    entries: [...['city.gpkg', 'roads.SHP', ...names, 'orphan.dbf', 'map.shx', 'roads.txt'].map(name =>
      ({ name, type: 'file' as const })), { name: 'map.shp', type: 'directory' }], truncated: false,
  } }))
  return mounted
}

it('keeps the ordinary file list when the GIS preview service is absent', async () => {
  const { view } = await listed()
  expect(view.queryByText(zh['dataset.raw'])).toBeNull()
  expect(view.getByText(names[0]!)).toBeTruthy()
  expect(view.queryByText(zh['dataset.layers'])).toBeNull()
})

it('groups only matching files, opens companions and restores each original row on request', async () => {
  const read = vi.fn<ReadLayers>()
  const { view, tabActions, script } = await listed(read)
  const rows = () => [...view.container.querySelectorAll('[data-files-entry]')].map(row => row.getAttribute('data-files-path'))
  const grouped = rows()
  expect(grouped).toEqual(['map.shp', 'city.gpkg', 'map.shx', 'orphan.dbf', 'roads.SHP', 'roads.txt'].map(name => ROOT + '/' + name))
  const shape = view.getByText('roads.SHP').closest('li')!
  const dataset = within(shape)
  fireEvent.click(dataset.getByText('4 个伴生文件'))
  for (const name of names) expect(dataset.getByRole('button', { name })).toBeTruthy()
  fireEvent.click(dataset.getByText('roads.PrJ'))
  expect(tabActions.openResource.mock.calls[0]?.[0]).toBe(fileAddressFor(SESSION, ROOT, ROOT + '/roads.PrJ'))
  const raw = view.getByRole('checkbox', { name: '原始文件列表' })
  fireEvent.click(raw)
  expect(view.queryByText(zh['dataset.layers'])).toBeNull()
  for (const name of names) expect(rows()).toContain(ROOT + '/' + name)
  fireEvent.click(raw)
  expect(rows()).toEqual(grouped)
  expect(read).not.toHaveBeenCalled()
  expect(script.list).toHaveBeenCalledTimes(1)
})

function reader() {
  const stat = vi.fn<Parameters<typeof datasetReader>[0]['workspaceFiles']['stat']>()
  const inspect = vi.fn<Parameters<typeof datasetReader>[0]['gisDataPreview']['inspect']>()
  const version = (version: string, bytes = 90) => ({ ok: true as const, value: { absolutePath: path, version, bytes } })
  stat.mockResolvedValue(version('a'))
  const read = datasetReader({ workspaceFiles: { stat }, gisDataPreview: { inspect } }, SESSION)
  return { read, stat, inspect, version }
}

it('reads layers only on expansion, revalidates the cache and refreshes on a same-size replacement', async () => {
  const { read, stat, inspect, version } = reader()
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof inspect>>>()
  inspect.mockReturnValueOnce(pending.promise)
  const { view } = await listed(read)
  const expand = view.getByRole('button', { name: 'city.gpkg 的图层' })
  expect(stat).not.toHaveBeenCalled()
  expect(inspect).not.toHaveBeenCalled()
  fireEvent.click(expand)
  expect(view.getByRole('status').textContent).toBe(zh.loading)
  await act(async () => { pending.resolve({ ok: true, value: metadata([station, stream], 3) }) })
  expect(inspect).toHaveBeenCalledWith(SESSION, path, { kind: 'metadata' }, expect.any(AbortSignal))
  expect(view.getByText('Stations').parentElement?.textContent).toContain('Point · 0 个要素 · EPSG:4326 · 范围 1, 2, 3, 4')
  expect(view.getByText('Streams').parentElement?.textContent).toContain('LineString · EPSG:4326')
  expect(view.getByText(zh.truncated)).toBeTruthy()
  const reopen = async () => {
    fireEvent.click(expand)
    expect(view.queryByText('Stations')).toBeNull()
    await act(async () => { fireEvent.click(expand) })
  }
  await reopen()
  expect(inspect).toHaveBeenCalledTimes(1)
  expect(view.getByText('Stations')).toBeTruthy()
  stat.mockResolvedValue(version('b'))
  inspect.mockResolvedValue({ ok: true, value: metadata([]) })
  await reopen()
  expect(inspect).toHaveBeenCalledTimes(2)
  expect(view.getByRole('status').textContent).toBe(zh['dataset.empty'])
  stat.mockResolvedValue(version('b', 91))
  await reopen()
  expect(inspect).toHaveBeenCalledTimes(3)
})

it('refuses a racing replacement, retries failures and cancels outstanding reads on switching to raw', async () => {
  const { read, stat, inspect, version } = reader()
  stat.mockResolvedValueOnce(version('old'))
  inspect.mockResolvedValueOnce({ ok: true, value: metadata([station]) })
    .mockResolvedValueOnce({ ok: true, value: { ok: false, code: 'FORMAT' } })
    .mockRejectedValueOnce(new Error('private path'))
  const { view } = await listed(read)
  fireEvent.click(view.getByText(zh['dataset.layers']))
  for (let attempt = 0; attempt < 3; attempt++) {
    expect((await view.findByRole('alert')).textContent).toContain(zh['dataset.failed'])
    expect(view.queryByText('Stations')).toBeNull()
    if (attempt < 2) fireEvent.click(view.getByText(zh.reload, { selector: 'button' }))
  }
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof inspect>>>()
  inspect.mockReturnValueOnce(pending.promise)
  await act(async () => { fireEvent.click(within(view.getByRole('alert')).getByRole('button')) })
  fireEvent.click(view.getByText(zh['dataset.raw']))
  expect(inspect.mock.lastCall?.[3]?.aborted).toBe(true)
  await act(async () => { pending.resolve({ ok: true, value: metadata([station]) }) })
  expect(view.queryByText('Stations')).toBeNull()
})
