// @vitest-environment jsdom
import { act, fireEvent, render, within } from '@testing-library/react'
import type { WorkspaceDirectoryListing } from '@deepseek-ai/dsh-api-workspace-files/types'
import { useState } from 'react'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { DatasetPreviewResult } from '../src/types.ts'
import { Pane, type ReadPreview } from '../src/client/Pane.tsx'
import type { AttachSelection } from '../src/client/AttachSelection.tsx'
import type { InspectDataset } from '../src/client/DatasetPane.tsx'
import { SwipeDivider } from '../src/client/SwipeDivider.tsx'
import { en } from '../src/client/locales.ts'
import type { ListWorkspaceDirectory } from '../src/client/useOverlays.tsx'
import { clearGisViewState } from '../src/client/view-state.ts'

it('settles a PNG once, refreshes by revision and cancels obsolete navigation', async () => {
  const signals: AbortSignal[] = []
  const read = vi.fn<ReadPreview>(async (sessionId, path, signal) => {
    signals.push(signal)
    if (signals.length > 4) return new Promise(() => {})
    if (path === 'pending.png') await new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => { resolve() }, { once: true })
    })
    return { ok: true, value: {
      name: path, path, sha256: 'a'.repeat(64), format: 'PNG', image: 'data:image/png;base64,AA==', layers: [],
      source: { sessionId, verified: false, callId: null, qc: null, recordedHash: null },
    } }
  })
  const tab = new AbortController()
  const view = (path: string, revision = 1) => {
    const navigation = { address: 'dsh-resource://file/session/s1/' + path, revision }
    const useTabInfo = () => ({ tab: { navigation, signal: tab.signal, actions: { close: vi.fn() } } })
    // The Host augments global slot props. This pane only consumes the tab hook.
    const slot = { useTabInfo, inspect: vi.fn(), attach: vi.fn(), viewer3d: vi.fn(), qgis: vi.fn() }
    return <Pane {...slot} read={read} t={key => en[key]} />
  }
  const ui = render(view('one.png'))
  try {
    await ui.findByTestId('gis-thumbnail')
    expect(ui.queryByTestId('gis-science-badge')).toBeNull()
    ui.rerender(view('one.png'))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 60)) })
    expect(read).toHaveBeenCalledTimes(1)
    expect(ui.queryByRole('status')).toBeNull()
    expect(ui.getByTestId('gis-thumbnail').getAttribute('src')).toContain('data:image/png')
    ui.rerender(view('one.png', 2))
    await ui.findByTestId('gis-thumbnail')
    expect(signals[0]?.aborted).toBe(true)
    expect(read).toHaveBeenCalledTimes(2)
    ui.rerender(view('pending.png'))
    ui.rerender(view('two.png'))
    await ui.findByText('two.png', { selector: 'h3' })
    expect(signals[2]?.aborted).toBe(true)
    expect(read).toHaveBeenCalledTimes(4)
    tab.abort()
    expect(signals[3]?.aborted).toBe(true)
  } finally { ui.unmount() }
})

it('attaches only a verified hit from the active Studio tab and refreshes on a pixel click', async () => {
  const selection = { revision: 8, layerId: 'roads', dataDigest: 'a'.repeat(64), fid: '9223372036854775807' }
  const frame = { projectRevision: 8, requestSeq: 4, sha256: 'b'.repeat(64), png: 'iVBORw0KGgo=',
    selection, layers: [{ layerId: selection.layerId, dataDigest: selection.dataDigest }] }
  const qgis = vi.fn(async () => ({ ok: true as const, frame }))
  const attach = vi.fn<AttachSelection>()
    .mockResolvedValueOnce({ ok: false, code: 'EXPIRED' })
    .mockImplementation(async () => ({ ok: true, expiresAt: Date.now() + 5000 }))
  const signal = new AbortController().signal
  const navigation = { address: 'dsh-resource://file/session/s1/map.qgz', revision: 1 }
  const useTabInfo = () => ({ tab: { navigation, signal, actions: { close: vi.fn() } } })
  const ui = render(<Pane {...{ useTabInfo, qgis, attach }} read={vi.fn()} inspect={vi.fn()} viewer3d={vi.fn()} t={key => en[key]} />)
  try {
    const viewer = await ui.findByTitle(en.map) as HTMLIFrameElement
    expect(viewer.sandbox?.value ?? viewer.getAttribute('sandbox')).toBe('allow-scripts')
    const source = viewer.contentWindow!
    const post = vi.spyOn(source, 'postMessage')
    fireEvent.load(viewer)
    const boot = post.mock.calls.at(-1)?.[0] as { challenge: string; loadGeneration: number }
    const hit = JSON.parse(/const hit = (.+)/u.exec(viewer.srcdoc)![1]!) as object
    const dispatch = (patch: object) => fireEvent(window, new MessageEvent('message', { source, origin: 'null',
      data: { ...hit, ...boot, type: 'gis-qgis-pick', ...patch } }))
    for (const patch of [{ revision: 7 }, { layerId: 'other' }, { dataDigest: 'f'.repeat(64) }]) {
      dispatch({ selection: { ...selection, ...patch } })
    }
    dispatch({ requestSeq: 3 })
    dispatch({ proof: 'wrong' })
    expect(ui.queryByTestId('gis-attach-selection')).toBeNull()
    dispatch({})
    expect(attach).not.toHaveBeenCalled()
    await act(async () => { fireEvent.click(ui.getByTestId('gis-attach-selection')) })
    expect(attach).toHaveBeenCalledWith('s1', { kind: 'qgis', ...selection }, 'roads / ' + selection.fid, expect.anything())
    expect(ui.getByRole('alert').textContent).toBe(en.selectionExpired)
    fireEvent.click(ui.getByRole('button', { name: en.selectionReselect }))
    expect(ui.queryByRole('region', { name: en.selectionSummary })).toBeNull()
    dispatch({})
    expect(ui.getByTestId('gis-attach-selection')).toBeTruthy()
    expect(attach).toHaveBeenCalledTimes(1)
    fireEvent.load(viewer)
    dispatch({})
    expect(ui.queryByTestId('gis-attach-selection')).toBeNull()
    const current = post.mock.calls.at(-1)?.[0] as object
    await act(async () => { dispatch({ ...current, type: 'gis-qgis-pixel', x: 15, y: 27 }) })
    expect(qgis).toHaveBeenLastCalledWith('s1', 'map.qgz', { projectRevision: 8, requestSeq: 4, x: 15, y: 27 }, expect.anything())
  } finally { ui.unmount() }
})

const crs = 'EPSG:4326'
const spatial = { comparable: true, units: { kind: 'geographic' as const } }
const bounds = { west: 10, south: 20, east: 18, north: 26 }
const validMask = 'f///////'
const leftHash = 'a'.repeat(64)
const rightHash = 'b'.repeat(64)
const rasterFixture: InspectDataset = async (sessionId, name, request) => {
  const sha256 = name === 'left.tif' ? leftHash : rightHash
  if (request.kind === 'metadata') return { ok: true, value: {
    kind: 'metadata', schemaVersion: 2, revision: sha256, sha256, name, format: 'GTiff', bytes: 200,
    scienceStatus: 'UNKNOWN', layers: [], totalLayers: 0,
    raster: { width: 8, height: 6, bands: 3, crs, crsKnown: true, ...spatial, bounds, resolution: null, noData: null, dataType: 'Byte' },
    source: { sessionId, callId: null, qc: null, recordedHash: null, verified: false },
  } }
  if (request.kind === 'raster') {
    const bands = request.bands ?? [1]
    const bandStats = bands.map(band => ({
      band, counts: [47, ...Array.from({ length: 31 }, () => 0)], validPixels: 47,
      range: [band * 10, band * 10] satisfies [number, number], noData: null,
    }))
    return { ok: true, value: {
      kind: 'raster', crs, bounds, validMask, coverage: 'valid', bands, band: bands[0] ?? 1, bandStats,
      histogram: bandStats.map(stats => stats.counts), scienceStatus: 'UNKNOWN', image: 'data:image/png;base64,AA==',
      sampledWidth: 8, sampledHeight: 6, dataType: 'Byte', noData: null, range: bandStats[0]?.range ?? null, overviews: 0,
    } }
  }
  throw new Error(`Unexpected read: ${request.kind}`)
}

it('attaches only the displayed raster bands, with the comparison bands and swipe position', async () => {
  const sessionId = 'raster-preview'
  const path = 'left.tif'
  const otherPath = 'right.tif'
  const rgb = Promise.withResolvers<undefined>()
  const inspect = vi.fn<InspectDataset>(async (...args) => {
    const [, name, request] = args
    if (name === path && request.kind === 'raster' && request.bands?.length === 3) await rgb.promise
    return rasterFixture(...args)
  })
  const attach = vi.fn<AttachSelection>().mockResolvedValue({ ok: false, code: 'EXPIRED' })
  const signal = new AbortController().signal
  const navigation = { address: `dsh-resource://file/session/${sessionId}/${path}`, revision: 1 }
  const useTabInfo = () => ({ tab: { navigation, signal, actions: { close: vi.fn() } } })
  const slot = { useTabInfo, inspect, attach, viewer3d: vi.fn(), qgis: vi.fn() }
  const ui = render(<Pane {...slot} read={vi.fn()} t={key => en[key]} />)
  try {
    await ui.findByTestId('gis-attach-selection')
    const histogram = ui.getByRole('img', { name: en.histogramTitle })
    expect(histogram).toBe(ui.getByTestId('gis-raster-histogram'))
    expect(histogram.querySelector('path')).toBeTruthy()
    expect(histogram.querySelectorAll('rect')).toHaveLength(1)
    expect(ui.queryByRole('button', { name: en.overlayBrowseWorkspace })).toBeNull()
    fireEvent.change(ui.getByTestId('gis-raster-band-mode'), { target: { value: 'rgb' } })
    expect(ui.queryByTestId('gis-attach-selection')).toBeNull()
    expect(inspect).toHaveBeenLastCalledWith(sessionId, path, expect.objectContaining({
      kind: 'raster', bands: [1, 2, 3], requestId: 'rst-2',
    }), expect.any(AbortSignal))
    await act(async () => { rgb.resolve(undefined) })
    fireEvent.change(ui.getByRole('combobox', { name: en.histogramBand }), { target: { value: '2' } })
    expect(ui.getAllByText('30')).toHaveLength(2)
    expect(ui.getByText(/47 of 48 preview pixels/)).toBeTruthy()
    fireEvent.change(ui.getByTestId('gis-overlay-path'), { target: { value: otherPath } })
    fireEvent.click(ui.getByTestId('gis-overlay-add'))
    const slider = await ui.findByRole('slider', { name: en.swipePosition })
    expect(inspect).toHaveBeenLastCalledWith(sessionId, otherPath, expect.objectContaining({
      kind: 'raster', bands: [1], targetCrs: crs, requestId: 'orst-3', window: bounds,
      targetGrid: { width: 8, height: 6, validMask }, noDataMask: 'transparent',
    }), expect.any(AbortSignal))
    fireEvent.keyDown(slider, { key: 'ArrowRight' })
    expect(slider.getAttribute('aria-valuenow')).toBe('55')
    const display = { window: null, noDataMask: 'transparent', stretch: { mode: 'percentile', low: 2, high: 98 } }
    await act(async () => { fireEvent.click(ui.getByTestId('gis-attach-selection')) })
    expect(attach).toHaveBeenCalledExactlyOnceWith(sessionId, {
      kind: 'raster', mode: 'swipe', position: 55,
      left: { ...display, path, sha256: leftHash, bands: [1, 2, 3] },
      right: { ...display, window: bounds, path: otherPath, sha256: rightHash, bands: [1] },
    }, `${path} / Bands 1, 2, 3 / percentile ↔ ${otherPath} / Band 1`, expect.any(AbortSignal))
  } finally {
    ui.unmount()
    clearGisViewState(sessionId, path)
  }
})

it('retries the raster read locally and reports coordinates in the source linear unit', async () => {
  vi.stubGlobal('PointerEvent', MouseEvent)
  const sessionId = 'raster-local-retry'
  const path = 'left.tif'
  const projected = 'EPSG:2263'
  let rasterReads = 0
  const inspect = vi.fn<InspectDataset>(async (...args) => {
    const result = await rasterFixture(...args)
    if (!result.ok) return result
    if (result.value.kind === 'metadata' && result.value.raster) {
      result.value.raster = { ...result.value.raster, crs: projected,
        units: { kind: 'projected', linearUnit: 'US survey foot', metersPerUnit: 0.3048006096 } }
    }
    if (result.value.kind === 'raster') {
      if (++rasterReads === 1) return { ok: false, code: 'READ_FAILED' }
      result.value.crs = projected
    }
    return result
  })
  const navigation = { address: `dsh-resource://file/session/${sessionId}/${path}`, revision: 1 }
  const signal = new AbortController().signal
  const useTabInfo = () => ({ tab: { navigation, signal, actions: { close: vi.fn() } } })
  const ui = render(<Pane {...{ useTabInfo, inspect }} attach={vi.fn()} read={vi.fn()} viewer3d={vi.fn()}
    qgis={vi.fn()} t={key => en[key]} />)
  onTestFinished(() => {
    ui.unmount()
    vi.unstubAllGlobals()
    clearGisViewState(sessionId, path)
  })
  fireEvent.click(await ui.findByRole('button', { name: en.retry }))
  const image = await ui.findByTestId('gis-band-preview')
  vi.spyOn(image, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 100))
  fireEvent.pointerMove(image, { clientX: 25, clientY: 31.25 })
  expect(ui.getByTestId('gis-raster-cursor').textContent).toBe('X 12 · Y 24.5 US survey foot')
  fireEvent.pointerMove(image, { clientX: 25, clientY: 3 })
  expect(ui.queryByTestId('gis-raster-cursor')).toBeNull()
  expect(inspect.mock.calls.map(([, , request]) => request.kind)).toEqual(['metadata', 'raster', 'raster'])
})

it('browses workspace folders and attaches a feature from the active vector layer', async () => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })
  const sessionId = 'vector-picker'
  const path = 'survey.gpkg'
  const overlayPath = 'overlays/water.geojson'
  const revision = 'c'.repeat(64)
  const layer = { name: 'roads', crs, crsKnown: true, ...spatial, geometry: 'Point', bounds: null, featureCount: 26, indexed: true }
  const pendingPage = Promise.withResolvers<DatasetPreviewResult>()
  let nextPageReads = 0
  const inspect = vi.fn<InspectDataset>(async (_sessionId, name, request) => {
    if (request.kind === 'metadata') return { ok: true, value: {
      kind: 'metadata', schemaVersion: 2, revision, sha256: leftHash, name, format: 'GPKG', bytes: 100,
      layers: [layer, { ...layer, name: 'stations' }], totalLayers: 2, raster: null, scienceStatus: 'UNKNOWN',
      source: { sessionId, callId: null, qc: null, recordedHash: null, verified: false },
    } }
    if (request.kind === 'vector-attributes' && request.offset === 25) {
      if (++nextPageReads === 1) return { ok: false, code: 'STALE' }
      return pendingPage.promise
    }
    if (request.kind === 'vector-attributes') return { ok: true, value: {
      kind: request.kind, fields: [{ name: 'site', type: 'String' }], totalFields: 1, totalRows: 26, more: true,
      rows: [{ id: request.layer === 0 ? '1' : '42', values: ['North'] }],
    } }
    if (request.kind === 'vector-viewport') {
      const count = name === overlayPath ? 144 : request.layer === 1 ? 26 : 0
      const features = Array.from({ length: count }, (_, index) => ({
        id: String(index + 1),
        shapes: [{ kind: 'point' as const, paths: [[[index, index]]] }],
        properties: { elevation: index },
      }))
      return { ok: true, value: {
        kind: request.kind, features, crs, bounds: count ? bounds : null, renderedFeatures: count,
        vertices: count, sampleLimited: name === overlayPath,
      } }
    }
    throw new Error(`Unexpected read: ${request.kind}`)
  })
  const archived = Promise.withResolvers<WorkspaceDirectoryListing | null>()
  const listWorkspace = vi.fn<ListWorkspaceDirectory>(async (_sessionId, directory) => {
    if (directory === 'archive') return archived.promise
    if (directory === 'overlays') return { path: directory, truncated: false, entries: [
      { name: 'water.geojson', type: 'file' }, { name: 'depth.tif', type: 'file' },
    ] }
    return { path: '', truncated: false, entries: [
      { name: 'archive', type: 'directory' }, { name: 'overlays', type: 'directory' }, { name: path, type: 'file' },
    ] }
  })
  const attach = vi.fn<AttachSelection>().mockResolvedValue({ ok: false, code: 'EXPIRED' })
  const navigation = { address: `dsh-resource://file/session/${sessionId}/${path}`, revision: 1 }
  const signal = new AbortController().signal
  const useTabInfo = () => ({ tab: { navigation, signal, actions: { close: vi.fn() } } })
  const ui = render(<Pane {...{ useTabInfo, inspect, listWorkspace, attach }}
    viewer3d={vi.fn()} qgis={vi.fn()} read={vi.fn()} t={key => en[key]} />)
  onTestFinished(() => { ui.unmount(); clearGisViewState(sessionId, path) })

  fireEvent.click(await ui.findByRole('checkbox', { name: 'FID 1' }))
  fireEvent.change(ui.getByTestId('gis-layer-select'), { target: { value: '1' } })
  expect(ui.queryByTestId('gis-attach-selection')).toBeNull()
  const row = await ui.findByTestId('gis-attr-row-42')
  fireEvent.click(within(row).getByRole('checkbox', { name: 'FID 42' }))
  await act(async () => { fireEvent.click(ui.getByTestId('gis-attach-selection')) })
  expect(attach).toHaveBeenCalledExactlyOnceWith(sessionId, {
    kind: 'vector', path, sha256: leftHash, layer: 1, revision, fids: ['42'],
  }, 'survey.gpkg / stations · 1 feature selected', expect.any(AbortSignal))

  expect(listWorkspace).not.toHaveBeenCalled()
  fireEvent.click(ui.getByRole('button', { name: en.overlayBrowseWorkspace }))
  const root = await ui.findByRole('combobox', { name: en.overlayWorkspaceEntry })
  expect(listWorkspace).toHaveBeenLastCalledWith(sessionId, '.', expect.any(AbortSignal))
  expect(within(root).queryByRole('option', { name: path })).toBeNull()
  fireEvent.change(root, { target: { value: 'archive' } })
  expect(listWorkspace).toHaveBeenLastCalledWith(sessionId, 'archive', expect.any(AbortSignal))
  const archivedSignal = listWorkspace.mock.lastCall?.[2]
  fireEvent.click(ui.getByRole('button', { name: en.overlayParentDirectory }))
  expect(archivedSignal?.aborted).toBe(true)
  fireEvent.change(await ui.findByRole('combobox', { name: en.overlayWorkspaceEntry }), { target: { value: 'overlays' } })
  expect(listWorkspace).toHaveBeenLastCalledWith(sessionId, 'overlays', expect.any(AbortSignal))
  await act(async () => {
    archived.resolve({ path: 'archive', truncated: false, entries: [{ name: 'old.fgb', type: 'file' }] })
  })
  const picker = await ui.findByRole('combobox', { name: en.overlayWorkspaceEntry })
  expect(within(picker).queryByRole('option', { name: 'depth.tif' })).toBeNull()
  expect(within(picker).queryByRole('option', { name: 'old.fgb' })).toBeNull()
  fireEvent.change(picker, { target: { value: overlayPath } })
  const input = ui.getByTestId('gis-overlay-path')
  if (!(input instanceof HTMLInputElement)) throw new Error('Expected an overlay path input')
  expect(input.value).toBe(overlayPath)
  fireEvent.click(ui.getByTestId('gis-overlay-add'))
  await ui.findByTestId('gis-compare-mode-overlay')
  expect(inspect).toHaveBeenLastCalledWith(sessionId, overlayPath, expect.objectContaining({
    kind: 'vector-viewport', targetCrs: crs,
  }), expect.any(AbortSignal))
  expect(ui.getByTestId('gis-overlay-draw-budget').textContent).toContain('144 / 144 features · 144 / 4,300 vertices')
  expect(ui.getByTestId('gis-overlay-draw-budget').textContent).toContain(en.overlayDrawLimited)
  fireEvent.change(ui.getByTestId('gis-layer-palette-0'), { target: { value: 'viridis' } })
  expect(ui.getByTestId('gis-legend').textContent).toContain('stations · elevation')
  expect(ui.getByTestId('gis-legend').textContent).toContain('Group 0')
  fireEvent.click(ui.getByTestId('gis-attr-next'))
  expect(ui.queryByTestId('gis-attr-row-42')).toBeNull()
  const stale = await within(ui.getByRole('region', { name: en.rows })).findByRole('alert')
  expect(stale.textContent).toContain(en.stalePage)
  fireEvent.click(within(stale).getByRole('button', { name: en.retry }))
  expect(nextPageReads).toBe(2)
  fireEvent.change(ui.getByTestId('gis-layer-select'), { target: { value: '0' } })
  expect(ui.queryByTestId('gis-compare-mode-overlay')).toBeNull()
  await ui.findByTestId('gis-attr-row-1')
  expect((await ui.findByTestId('gis-vector-empty')).textContent).toBe(en.emptyView)
  await act(async () => { pendingPage.resolve({ ok: true, value: {
    kind: 'vector-attributes', fields: [], totalFields: 0, totalRows: 26, more: false, rows: [{ id: '99', values: [] }],
  } }) })
  expect(ui.queryByTestId('gis-attr-row-99')).toBeNull()
  expect(ui.getByTestId('gis-attr-row-1')).toBeTruthy()
})

it('ignores repeated Enter and lets a replacement overlay finish after a cancelled read', async () => {
  const sessionId = 'overlay-request'
  const path = 'left.tif'
  const oldPath = 'old.tif'
  const nextPath = 'next.tif'
  const old = Promise.withResolvers<DatasetPreviewResult>()
  const next = Promise.withResolvers<undefined>()
  const inspect = vi.fn<InspectDataset>(async (...args) => {
    const [, name, request] = args
    if (request.kind === 'raster' && name === oldPath) return old.promise
    if (request.kind === 'raster' && name === nextPath) await next.promise
    return rasterFixture(...args)
  })
  const navigation = { address: `dsh-resource://file/session/${sessionId}/${path}`, revision: 1 }
  const signal = new AbortController().signal
  const useTabInfo = () => ({ tab: { navigation, signal, actions: { close: vi.fn() } } })
  const ui = render(<Pane {...{ useTabInfo, inspect }} attach={vi.fn()} read={vi.fn()} viewer3d={vi.fn()}
    qgis={vi.fn()} t={key => en[key]} />)
  onTestFinished(() => { ui.unmount(); clearGisViewState(sessionId, path) })
  await ui.findByTestId('gis-band-preview')
  const input = ui.getByTestId('gis-overlay-path')
  const add = ui.getByTestId('gis-overlay-add')
  if (!(add instanceof HTMLButtonElement)) throw new Error('Expected an add overlay button')
  const pressEnter = () => fireEvent.keyDown(input, { key: 'Enter' })
  fireEvent.change(input, { target: { value: oldPath } })
  await act(async () => {
    pressEnter()
    pressEnter()
  })
  pressEnter()
  fireEvent.click(add)
  expect(add.disabled).toBe(true)
  expect(inspect.mock.calls.filter(([, name, request]) => name === oldPath && request.kind === 'metadata')).toHaveLength(1)
  expect(inspect).toHaveBeenLastCalledWith(sessionId, oldPath, expect.objectContaining({ kind: 'raster' }), expect.any(AbortSignal))
  const oldSignal = inspect.mock.lastCall?.[3]

  fireEvent.change(input, { target: { value: nextPath } })
  expect(oldSignal?.aborted).toBe(true)
  expect(add.disabled).toBe(false)
  await act(async () => { pressEnter() })
  expect(inspect).toHaveBeenLastCalledWith(sessionId, nextPath, expect.objectContaining({ kind: 'raster' }), expect.any(AbortSignal))
  await act(async () => { old.resolve({ ok: false, code: 'FORMAT' }) })
  expect(add.disabled).toBe(true)
  expect(ui.queryByTestId('gis-overlay-error')).toBeNull()
  expect(ui.queryByTestId('gis-compare-raster-preview')).toBeNull()
  await act(async () => { next.resolve(undefined) })
  expect(ui.getByTestId('gis-compare-raster-preview')).toBeTruthy()
  expect(add.disabled).toBe(false)
})

it('moves the labeled swipe slider by five points and stays within its bounds', () => {
  function Comparison() {
    const [position, setPosition] = useState(86)
    return <SwipeDivider position={position} onPositionChange={setPosition} label={en.swipePosition} />
  }

  const ui = render(<Comparison />)
  try {
    const slider = ui.getByRole('slider', { name: en.swipePosition })
    expect(slider).toBe(ui.getByTestId('gis-swipe-divider'))
    expect(slider.tabIndex).toBe(0)
    expect(slider.getAttribute('aria-valuemin')).toBe('5')
    expect(slider.getAttribute('aria-valuemax')).toBe('95')
    fireEvent.keyDown(slider, { key: 'ArrowRight' })
    expect(slider.getAttribute('aria-valuenow')).toBe('91')
    fireEvent.keyDown(slider, { key: 'ArrowRight' })
    expect(slider.getAttribute('aria-valuenow')).toBe('95')
    act(() => {
      for (let i = 0; i < 19; i++) fireEvent.keyDown(slider, { key: 'ArrowLeft' })
    })
    expect(slider.getAttribute('aria-valuenow')).toBe('5')
    expect(slider.style.left).toBe('5%')
  } finally { ui.unmount() }
})

it('captures a swipe drag, measures it against the stage and stops on release or cancel', () => {
  const onPositionChange = vi.fn()
  const onStagePointerDown = vi.fn()
  const ui = render(
    <div data-testid="stage" onPointerDown={onStagePointerDown}>
      <SwipeDivider position={50} onPositionChange={onPositionChange} label={en.swipePosition} />
    </div>,
  )
  try {
    const stage = ui.getByTestId('stage')
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, 200, 100))
    const slider = ui.getByTestId('gis-swipe-divider')
    const capture = vi.fn()
    Object.defineProperty(slider, 'setPointerCapture', { value: capture })

    fireEvent.pointerMove(slider, { pointerId: 7, clientX: 200 })
    fireEvent.pointerDown(slider, { pointerId: 7 })
    expect(capture).toHaveBeenCalledWith(7)
    expect(onStagePointerDown).not.toHaveBeenCalled()
    fireEvent.pointerMove(slider, { pointerId: 7, clientX: 80 })
    fireEvent.pointerMove(slider, { pointerId: 7, clientX: 203 })
    fireEvent.pointerMove(slider, { pointerId: 7, clientX: 320 })
    fireEvent.pointerUp(slider, { pointerId: 7 })
    fireEvent.pointerMove(slider, { pointerId: 7, clientX: 200 })
    fireEvent.pointerDown(slider, { pointerId: 8 })
    fireEvent.pointerCancel(slider, { pointerId: 8 })
    fireEvent.pointerMove(slider, { pointerId: 8, clientX: 200 })
    expect(onPositionChange.mock.calls).toEqual([[5], [52], [95]])
  } finally { ui.unmount() }
})

it.each(['no-overlap', 'all-nodata'] as const)('keeps %s rasters out of the comparison and selection', async (coverage) => {
  const sessionId = `raster-${coverage}`
  const path = 'left.tif'
  const inspect: InspectDataset = async (...args) => {
    const result = await rasterFixture(...args)
    if (args[1] !== path && result.ok && result.value.kind === 'raster') {
      return { ok: true, value: { ...result.value, coverage, validMask: 'AAAAAAAA' } }
    }
    return result
  }
  const navigation = { address: `dsh-resource://file/session/${sessionId}/${path}`, revision: 1 }
  const signal = new AbortController().signal
  const useTabInfo = () => ({ tab: { navigation, signal, actions: { close: vi.fn() } } })
  const ui = render(<Pane {...{ useTabInfo, inspect }} attach={vi.fn()} read={vi.fn()} viewer3d={vi.fn()}
    qgis={vi.fn()} t={key => en[key]} />)
  onTestFinished(() => { ui.unmount(); clearGisViewState(sessionId, path) })
  await ui.findByTestId('gis-band-preview')
  fireEvent.change(ui.getByTestId('gis-overlay-path'), { target: { value: 'empty.tif' } })
  fireEvent.click(ui.getByTestId('gis-overlay-add'))
  expect((await ui.findByTestId('gis-overlay-error')).textContent).toContain(
    coverage === 'no-overlap' ? 'NO_OVERLAP' : 'NO_VALID_DATA')
  expect(ui.queryByTestId('gis-compare-raster-preview')).toBeNull()
  expect(ui.getByTestId('gis-attach-selection').textContent).not.toContain('empty.tif')
})

it('disables comparison for a named CRS without reliable OSR units', async () => {
  const sessionId = 'unsupported-crs'
  const path = 'left.tif'
  const inspect = vi.fn<InspectDataset>(async (...args) => {
    const result = await rasterFixture(...args)
    if (result.ok && result.value.kind === 'metadata' && result.value.raster) {
      result.value.raster = { ...result.value.raster, comparable: false, units: null, crs: 'Local survey' }
    }
    return result
  })
  const navigation = { address: `dsh-resource://file/session/${sessionId}/${path}`, revision: 1 }
  const signal = new AbortController().signal
  const useTabInfo = () => ({ tab: { navigation, signal, actions: { close: vi.fn() } } })
  const ui = render(<Pane {...{ useTabInfo, inspect }} attach={vi.fn()} read={vi.fn()} viewer3d={vi.fn()}
    qgis={vi.fn()} t={key => en[key]} />)
  onTestFinished(() => { ui.unmount(); clearGisViewState(sessionId, path) })
  await ui.findByTestId('gis-band-preview')
  const input = ui.getByTestId('gis-overlay-path')
  fireEvent.change(input, { target: { value: 'other.tif' } })
  expect(ui.getByTestId('gis-overlay-add').hasAttribute('disabled')).toBe(true)
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(ui.getByTestId('gis-overlay-error').textContent).toContain(en.UNKNOWN_CRS)
  expect(inspect.mock.calls.every(([, name]) => name === path)).toBe(true)
})
