// @vitest-environment jsdom
import { writeFileSync } from 'node:fs'
import { act, fireEvent, render } from '@testing-library/react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { useState } from 'react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ThemePresenter } from '../../../client/ui-layout/src/client/theme-presenter.ts'
import type { AttachSelection } from '../src/client/AttachSelection.tsx'
import { DatasetPane, type InspectDataset } from '../src/client/DatasetPane.tsx'
import { en } from '../src/client/locales.ts'
import { MapView, type MapLayerSpec, type MapViewProps } from '../src/client/MapView.tsx'
import { clearGisViewState, restoreGisViewState } from '../src/client/view-state.ts'
import { contrast, workbenchTheme } from './panel-contrast.client.ts'

function measureLabel(text: string): TextMetrics {
  const width = text.length * 7
  return {
    width, actualBoundingBoxLeft: 0, actualBoundingBoxRight: width,
    actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2,
    fontBoundingBoxAscent: 8, fontBoundingBoxDescent: 2, emHeightAscent: 8, emHeightDescent: 2,
    alphabeticBaseline: 0, hangingBaseline: 0, ideographicBaseline: 0,
  }
}

function recordingContext() {
  const strokes: string[] = []
  const labels: { text: string; x: number; y: number; color: string }[] = []
  const backgrounds: string[] = []
  const hit = vi.fn(() => true)
  const drawImage = vi.fn()
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    setTransform: vi.fn(), save: vi.fn(), restore: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), fill: vi.fn(),
    rect: vi.fn(), clip: vi.fn(), clearRect: vi.fn(), drawImage, isPointInStroke: hit,
    stroke() { strokes.push(ctx.strokeStyle) },
    measureText: measureLabel,
    fillText(text: string, x: number, y: number) { labels.push({ text, x, y, color: ctx.fillStyle }) },
    fillRect() { backgrounds.push(ctx.fillStyle) },
  }
  const canvasContext: Partial<CanvasRenderingContext2D> = ctx
  return { ctx: canvasContext as CanvasRenderingContext2D, drawImage, hit, strokes, labels, backgrounds }
}

it('drafts overlay buffer questions in the source CRS after reprojection', async () => {
  const { ctx } = recordingContext()
  const flushFrame = mockAnimationFrames()
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('Path2D', class { moveTo() {} lineTo() {} })
  vi.stubGlobal('PointerEvent', MouseEvent)
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
  onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

  const sessionId = 'cross-crs-draft' as SessionId
  const path = 'primary.gpkg'
  const overlayPath = 'overlay.geojson'
  const displayCrs = 'EPSG:3857'
  const sourceCrs = 'EPSG:4326'
  const revision = 'b'.repeat(64)
  const bounds = { west: 1000, south: 2000, east: 2000, north: 3000 }
  const feature = { id: '42', properties: {}, shapes: [{ kind: 'line' as const, paths: [[[1000, 2000], [2000, 3000]]] }] }
  const inspect = vi.fn<InspectDataset>(async (_sessionId, name, request) => {
    const overlay = name === overlayPath
    if (request.kind === 'metadata') return { ok: true, value: {
      kind: request.kind, schemaVersion: 2, revision, sha256: (overlay ? 'c' : 'a').repeat(64), name,
      format: overlay ? 'GeoJSON' : 'GPKG', bytes: 100, totalLayers: 1, raster: null, scienceStatus: 'UNKNOWN',
      layers: [{
        name: overlay ? 'streams' : 'roads', crs: overlay ? sourceCrs : displayCrs, crsKnown: true,
        comparable: true, units: overlay ? { kind: 'geographic' } : { kind: 'projected', linearUnit: 'metre', metersPerUnit: 1 },
        geometry: 'Line String', bounds: overlay ? null : bounds, featureCount: 1, indexed: true,
      }],
      source: { sessionId, callId: null, qc: null, recordedHash: null, verified: false },
    } }
    if (request.kind === 'vector-viewport') return { ok: true, value: {
      kind: request.kind, features: [overlay ? feature : { ...feature, id: '1' }],
      crs: displayCrs, bounds, renderedFeatures: 1, vertices: 2, sampleLimited: false,
    } }
    if (request.kind === 'vector-attributes') return { ok: true, value: {
      kind: request.kind, fields: [], totalFields: 0, totalRows: 1, more: false, rows: [],
    } }
    throw new Error(`Unexpected read: ${request.kind}`)
  })
  const attach = vi.fn<AttachSelection>().mockResolvedValue({ ok: true, expiresAt: Date.now() + 5000 })
  const signal = new AbortController().signal
  const ui = render(<DatasetPane {...{ sessionId, path, signal, inspect, attach }} t={key => en[key]} />)
  onTestFinished(() => { ui.unmount(); clearGisViewState(sessionId, path) })

  fireEvent.change(await ui.findByTestId('gis-overlay-path'), { target: { value: overlayPath } })
  fireEvent.click(ui.getByTestId('gis-overlay-add'))
  fireEvent.click(await ui.findByTestId('gis-compare-mode-side-by-side'))
  expect(inspect).toHaveBeenCalledWith(sessionId, overlayPath, expect.objectContaining({
    kind: 'vector-viewport', layer: 0, targetCrs: displayCrs,
  }), expect.any(AbortSignal))

  flushFrame(0)
  const canvas = ui.getByLabelText(`${en.map} (${en.mapB})`)
  if (!(canvas instanceof HTMLCanvasElement)) throw new Error('Expected the comparison canvas')
  canvas.setPointerCapture = vi.fn()
  fireEvent.pointerDown(canvas, { clientX: 100, clientY: 50 })
  fireEvent.pointerUp(canvas, { clientX: 100, clientY: 50 })
  fireEvent.click(ui.getByText(en.selectionSuggestions))
  await act(async () => { fireEvent.click(ui.getByRole('button', { name: en.selectionBuffer })) })
  expect(attach).toHaveBeenCalledExactlyOnceWith(sessionId, {
    kind: 'vector', path: overlayPath, sha256: 'c'.repeat(64), layer: 0, fids: ['42'], revision,
  }, 'overlay.geojson / streams · 1 feature selected', expect.any(AbortSignal), {
    text: [en.selectionBuffer, '2D map · 1 feature selected', 'CRS: EPSG:4326'].join('\n'),
  })
})

it('reads the new layer extent after locating a FID on the previous layer', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

  const sessionId = 'fid-then-switch' as SessionId
  const path = 'survey.gpkg'
  const crs = 'EPSG:3857'
  const revision = 'd'.repeat(64)
  const layerBounds = (center: number) => ({ west: center - 1, south: center - 1, east: center + 1, north: center + 1 })
  const layers = [10, 100].map(center => ({
    name: `Stations ${center}`, crs, crsKnown: true, comparable: true,
    units: { kind: 'projected' as const, linearUnit: 'metre', metersPerUnit: 1 },
    bounds: layerBounds(center), geometry: 'Point', featureCount: 1, indexed: true,
  }))
  const feature = { id: '42', properties: {}, shapes: [{ kind: 'point' as const, paths: [[[10, 10]]] }] }
  const inspect = vi.fn<InspectDataset>(async (_sessionId, name, request) => {
    if (request.kind === 'metadata') return { ok: true, value: {
      kind: request.kind, schemaVersion: 2, revision, sha256: 'a'.repeat(64), name, format: 'GPKG', bytes: 100,
      layers, totalLayers: 2, raster: null, scienceStatus: 'UNKNOWN',
      source: { sessionId, callId: null, qc: null, recordedHash: null, verified: false },
    } }
    if (request.kind === 'vector-attributes') return { ok: true, value: {
      kind: request.kind, fields: [], totalFields: 0, totalRows: 1, more: false,
      rows: [{ id: request.layer === 0 ? '42' : '99', values: [] }],
    } }
    if (request.kind === 'vector-viewport') return { ok: true, value: {
      kind: request.kind, features: request.layer === 0 ? [feature] : [{ ...feature, id: '99',
        shapes: [{ kind: 'point', paths: [[[100, 100]]] }] }],
      crs, bounds: layers[request.layer]!.bounds, renderedFeatures: 1, vertices: 1, sampleLimited: false,
    } }
    if (request.kind === 'vector-feature') return { ok: true, value: {
      kind: request.kind, feature, crs, bounds: { west: 10, east: 10, south: 10, north: 10 },
    } }
    throw new Error(`Unexpected read: ${request.kind}`)
  })
  const signal = new AbortController().signal
  const ui = render(<DatasetPane {...{ sessionId, path, signal, inspect }} attach={vi.fn()} t={key => en[key]} />)
  onTestFinished(() => { ui.unmount(); clearGisViewState(sessionId, path) })

  const readCurrentWindow = async (layer: number) => {
    await act(async () => { fireEvent.click(ui.getByTestId('gis-map-load-window')) })
    const request = inspect.mock.calls.map(([, , value]) => value).findLast(value => value.kind === 'vector-viewport')
    if (request?.kind !== 'vector-viewport' || request.layer !== layer || !request.window) {
      throw new Error(`Expected a viewport request for layer ${layer}`)
    }
    return request.window
  }
  fireEvent.click(await ui.findByTestId('gis-fid-zoom-42'))
  expect((await ui.findByTestId('gis-fid-status')).textContent).toBe(`${en.fidLocated} #42`)
  const focused = await readCurrentWindow(0)
  expect((focused.west + focused.east) / 2).toBeCloseTo(10)
  expect(focused.east - focused.west).toBeLessThan(1)

  fireEvent.change(ui.getByTestId('gis-layer-select'), { target: { value: '1' } })
  await ui.findByTestId('gis-fid-zoom-99')
  const switched = await readCurrentWindow(1)
  expect((switched.west + switched.east) / 2).toBeCloseTo(100)
  expect((switched.south + switched.north) / 2).toBeCloseTo(100)
  expect(switched.east - switched.west).toBeGreaterThanOrEqual(2)
})

it('repaints both comparison canvases when the presented theme changes', async () => {
  const theme = await workbenchTheme()
  const presenter = new ThemePresenter()
  const primary = recordingContext()
  const secondary = recordingContext()
  const flushFrame = mockAnimationFrames()
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('Path2D', class { moveTo() {} lineTo() {} })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    return this.getAttribute('aria-label') === en.map ? primary.ctx : secondary.ctx
  })
  // jsdom does not compute inherited custom properties on the canvas.
  const getComputedStyle = window.getComputedStyle
  const style = vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) =>
    getComputedStyle(element instanceof HTMLCanvasElement ? document.body : element, pseudo))

  const feature = { id: 'road', properties: {}, shapes: [{ kind: 'line' as const, paths: [[[0, 0], [1, 1]]] }] }
  const bounds = { west: 0, south: 0, east: 1, north: 1 }
  const layers: MapLayerSpec[] = [
    { id: 'a', label: 'Roads A', features: [feature], visible: true, opacity: 1, palette: 'teal', bounds },
    { id: 'b', label: 'Roads B', features: [feature], visible: true, opacity: 1, palette: 'coral', bounds },
  ]
  onTestFinished(() => {
    presenter.dispose()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  theme.setTheme('light')
  presenter.apply(theme.getTheme())
  const ui = render(<MapView crs="EPSG:4326" layers={layers} baseBounds={bounds} selectedFid={feature.id}
    highlightedFeature={null} highlightedBounds={null} focusBounds={null} focusNonce={0}
    compareMode="side-by-side" swipePos={50} t={key => en[key]} />)
  flushFrame(0)
  onTestFinished(() => {
    ui.unmount()
  })

  const read = () => theme.getTheme().active.tokens
  const light = read()
  expect(primary.backgrounds.at(-1)).toBe(light['--dsw-alias-bg-layer-3'])
  expect(secondary.backgrounds.at(-1)).toBe(light['--dsw-alias-bg-layer-3'])
  const canvases = ui.container.querySelectorAll('canvas')
  for (const recorded of [primary, secondary]) {
    recorded.labels.length = 0
    recorded.strokes.length = 0
  }

  await act(async () => {
    theme.setTheme('dark')
    presenter.apply(theme.getTheme())
  })
  flushFrame(16)
  const dark = read()
  expect(primary.backgrounds.at(-1)).toBe(dark['--dsw-alias-bg-layer-3'])
  expect(secondary.backgrounds.at(-1)).toBe(dark['--dsw-alias-bg-layer-3'])
  expect(ui.container.querySelectorAll('canvas')[0]).toBe(canvases[0])
  expect(ui.container.querySelectorAll('canvas')[1]).toBe(canvases[1])
  for (const [recorded, dataStroke] of [[primary, 'rgba(15, 118, 110, 1.000)'], [secondary, 'rgba(194, 65, 12, 1.000)']] as const) {
    expect(recorded.labels.map(label => label.color)).toContain(dark['--dsw-alias-label-secondary'])
    expect(recorded.strokes).toEqual(expect.arrayContaining([
      dataStroke, dark['--dsw-alias-border-l2'], dark['--dsw-alias-bg-overlay'], dark['--dsw-alias-state-warn-label'],
    ]))
  }
  for (const [scheme, tokens] of [['light', light], ['dark', dark]] as const) {
    const background = tokens['--dsw-alias-bg-layer-3']!
    const label = contrast(tokens['--dsw-alias-label-secondary']!, background)
    const outline = contrast(tokens['--dsw-alias-state-warn-label']!, tokens['--dsw-alias-bg-overlay']!)
    expect(label).toBeGreaterThanOrEqual(4.5)
    expect(outline).toBeGreaterThanOrEqual(3)
    console.info(`Map ${scheme} contrast | graticule labels ${label.toFixed(2)}:1 · selection outline on halo ${outline.toFixed(2)}:1`)
  }

  ui.unmount()
  style.mockClear()
  document.body.setAttribute('data-ds-dark-theme', 'updated')
  await Promise.resolve()
  flushFrame(32)
  expect(style).not.toHaveBeenCalled()
})

it('keeps graticule labels within the canvas and clear of the map controls', () => {
  const width = 244
  const height = 260
  const flushFrame = mockAnimationFrames()
  const { ctx, labels } = recordingContext()
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
  vi.spyOn(HTMLCanvasElement.prototype, 'clientWidth', 'get').mockReturnValue(width)
  vi.spyOn(HTMLCanvasElement.prototype, 'clientHeight', 'get').mockReturnValue(height)
  onTestFinished(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  // This extent puts grid lines near both side edges and inside both reserved bands.
  const bounds = { west: 104, south: 35, east: 120, north: 43.6 }
  const layer: MapLayerSpec = { id: 'primary', label: 'Map', features: [], visible: true, opacity: 1, palette: 'teal',
    bounds, units: { kind: 'geographic' } }
  const ui = render(<MapView crs="EPSG:4326" layers={[layer]} baseBounds={bounds} selectedFid={null}
    highlightedFeature={null} highlightedBounds={null} focusBounds={null} focusNonce={0}
    compareMode="overlay" swipePos={50} t={key => en[key]} />)

  onTestFinished(() => { ui.unmount() })
  flushFrame(0)
  expect(labels.map(label => label.text)).toEqual(['110.000°', '40.000°'])
  for (const { text, x, y } of labels) {
    const metrics = measureLabel(text)
    expect(x).toBeGreaterThanOrEqual(6)
    expect(x + metrics.width).toBeLessThanOrEqual(width - 6)
    expect(y - metrics.actualBoundingBoxAscent).toBeGreaterThanOrEqual(0)
    expect(y + metrics.actualBoundingBoxDescent).toBeLessThanOrEqual(height)
  }
})

it('picks only visible swipe paths in CSS pixels and routes each comparison canvas to its own features', () => {
  const primary = recordingContext()
  const secondary = recordingContext()
  const detached = recordingContext()
  const flushFrame = mockAnimationFrames()
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('Path2D', class { moveTo() {} lineTo() {} })
  vi.stubGlobal('PointerEvent', MouseEvent)
  vi.stubGlobal('devicePixelRatio', 2)
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    if (!this.isConnected) return detached.ctx
    return this.getAttribute('aria-label') === en.map ? primary.ctx : secondary.ctx
  })
  onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })
  const bounds = { west: 0, south: 0, east: 1000, north: 1000 }
  const features = ['a', 'b'].map(name => ({
    id: '1', properties: { name }, shapes: [{ kind: 'line' as const, paths: [[[0, 0], [1000, 1000]]] }],
  }))
  const layers: MapLayerSpec[] = features.map((feature, index) => ({
    id: index === 0 ? 'primary' : 'overlay', label: feature.properties.name, features: [feature],
    visible: true, opacity: 1, palette: 'teal', bounds,
    units: { kind: 'projected', linearUnit: 'US survey foot', metersPerUnit: 1200 / 3937 },
  }))
  const select = vi.fn<NonNullable<MapViewProps['onSelectFeature']>>()
  const props = { crs: 'EPSG:2263', layers, baseBounds: bounds, selectedFid: null, highlightedFeature: null,
    highlightedBounds: null, focusBounds: null, focusNonce: 0, swipePos: 50, onSelectFeature: select }
  const view = (mode: 'swipe' | 'overlay' | 'side-by-side') => <MapView {...props} compareMode={mode} t={key => en[key]} />
  const ui = render(view('overlay'))
  onTestFinished(() => { ui.unmount() })
  flushFrame(0)
  const pick = (canvas: HTMLCanvasElement, clientX: number) => {
    canvas.setPointerCapture = vi.fn()
    fireEvent.pointerDown(canvas, { clientX, clientY: 50 })
    fireEvent.pointerUp(canvas, { clientX, clientY: 50 })
    return select.mock.lastCall?.[0]
  }
  const canvas = ui.getByTestId('gis-map-stage').querySelector('canvas')!
  expect(ui.getByTestId('gis-scale-bar').textContent).toBe('100 m')
  expect(pick(canvas, 100)).toBe(features[1])
  ui.rerender(view('swipe'))
  flushFrame(16)
  expect([...ui.getByTestId('gis-map-stage').querySelectorAll('canvas')]).toEqual([canvas])
  expect(primary.drawImage).toHaveBeenCalledTimes(2)
  expect(pick(canvas, 239)).toBe(features[0])
  expect(primary.hit).toHaveBeenLastCalledWith(expect.anything(), 478, 100)
  expect(pick(canvas, 240)).toBe(features[1])
  primary.hit.mockReturnValueOnce(false)
  expect(pick(canvas, 260)).toBeNull()
  ui.rerender(view('side-by-side'))
  flushFrame(32)
  const pair = ui.getByTestId('gis-map-side-by-side').querySelectorAll('canvas')
  expect(pair).toHaveLength(2)
  expect(pick(pair[0]!, 300)).toBe(features[0])
  expect(pick(pair[1]!, 100)).toBe(features[1])
  expect(secondary.hit).toHaveBeenCalledOnce()
})

function mockAnimationFrames() {
  const pending = new Map<number, FrameRequestCallback>()
  let nextId = 0
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    pending.set(++nextId, callback)
    return nextId
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { pending.delete(id) })
  return (timestamp: number) => {
    if (!pending.size) return
    const callbacks = [...pending.values()]
    pending.clear()
    act(() => { for (const callback of callbacks) callback(timestamp) })
  }
}

it('reuses swipe geometry and resets the backing store only for new pixel dimensions', async () => {
  const visible = recordingContext()
  const buffer = recordingContext()
  const flushFrame = mockAnimationFrames()
  let width = 480
  let resize = () => {}
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: ResizeObserverCallback) { resize = () => { callback([], this) } }
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  const initialMedia = new EventTarget()
  const matchMedia = vi.fn(() => new EventTarget()).mockReturnValueOnce(initialMedia)
  vi.stubGlobal('matchMedia', matchMedia)
  vi.stubGlobal('Path2D', class { moveTo() {} lineTo() {} })
  vi.stubGlobal('devicePixelRatio', 1)
  vi.spyOn(HTMLCanvasElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
  vi.spyOn(HTMLCanvasElement.prototype, 'clientHeight', 'get').mockReturnValue(360)
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    return this.isConnected ? visible.ctx : buffer.ctx
  })
  const widthWrites = vi.spyOn(HTMLCanvasElement.prototype, 'width', 'set')
  const heightWrites = vi.spyOn(HTMLCanvasElement.prototype, 'height', 'set')
  onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

  const bounds = { west: 0, south: 0, east: 100, north: 100 }
  const feature = { id: '1', properties: {}, shapes: [{ kind: 'line' as const, paths: [[[0, 0], [100, 100]]] }] }
  const layers: MapLayerSpec[] = ['primary', 'overlay'].map(id => ({
    id, label: id, features: [feature], visible: true, opacity: 1, palette: 'teal', bounds,
  }))
  const view = (pos: number, mapLayers = layers) => <MapView crs="EPSG:3857" layers={mapLayers} baseBounds={bounds}
    selectedFid={null} highlightedFeature={null} highlightedBounds={null} focusBounds={null} focusNonce={0}
    compareMode="swipe" swipePos={pos} t={key => en[key]} />
  const ui = render(view(50))
  onTestFinished(() => { ui.unmount() })
  flushFrame(0)
  const canvas = ui.getByTestId('gis-map-stage').querySelector('canvas')!
  const bufferStrokeCount = () => buffer.strokes.length
  expect(bufferStrokeCount()).toBe(2)
  widthWrites.mockClear()
  heightWrites.mockClear()
  visible.drawImage.mockClear()

  ui.rerender(view(51))
  ui.rerender(view(62))
  expect(visible.drawImage).not.toHaveBeenCalled()
  flushFrame(16)
  expect(visible.drawImage).toHaveBeenCalledTimes(2)
  expect(bufferStrokeCount()).toBe(2)

  fireEvent.click(ui.getByTestId('gis-map-zoom-in'))
  flushFrame(32)
  expect(bufferStrokeCount()).toBe(4)
  const nextLayers = layers.map(layer => ({ ...layer, features: [{ ...feature, id: 'next' }] }))
  ui.rerender(view(62, nextLayers))
  flushFrame(48)
  expect(bufferStrokeCount()).toBe(6)

  const style = document.body.getAttribute('style')
  const restoreStyle = () => {
    if (style === null) document.body.removeAttribute('style')
    else document.body.setAttribute('style', style)
  }
  onTestFinished(restoreStyle)
  await act(async () => { document.body.style.setProperty('--dsw-alias-bg-layer-3', '#234567') })
  flushFrame(64)
  expect(bufferStrokeCount()).toBe(8)
  expect(visible.backgrounds.at(-1)).toBe('#234567')
  expect(widthWrites).not.toHaveBeenCalled()
  expect(heightWrites).not.toHaveBeenCalled()
  await act(async () => { restoreStyle() })

  width = 510
  resize()
  flushFrame(80)
  expect(bufferStrokeCount()).toBe(10)
  expect(canvas.width).toBe(510)
  expect(widthWrites).toHaveBeenCalledTimes(3)
  expect(heightWrites).not.toHaveBeenCalled()

  vi.stubGlobal('devicePixelRatio', 2)
  initialMedia.dispatchEvent(new Event('change'))
  flushFrame(96)
  expect(bufferStrokeCount()).toBe(12)
  expect([canvas.width, canvas.height]).toEqual([1020, 720])
  expect(widthWrites).toHaveBeenCalledTimes(6)
  expect(heightWrites).toHaveBeenCalledTimes(3)
  expect(matchMedia).toHaveBeenLastCalledWith('(resolution: 2dppx)')
})

it('stores only released swipe positions and keyboard commits in the dataset view', async () => {
  const sessionId = 'swipe-persistence' as SessionId
  const path = 'before.tif'
  const revision = 'a'.repeat(64)
  const crs = 'EPSG:4326'
  const bounds = { west: 10, south: 20, east: 11, north: 21 }
  const inspect: InspectDataset = async (id, name, request) => {
    if (request.kind === 'metadata') return { ok: true, value: {
      kind: 'metadata', schemaVersion: 2, revision, sha256: revision, name, format: 'GTiff', bytes: 100,
      scienceStatus: 'UNKNOWN', layers: [], totalLayers: 0,
      raster: { width: 1, height: 1, bands: 1, crs, crsKnown: true, comparable: true, units: { kind: 'geographic' },
        bounds, resolution: null, noData: null, dataType: 'Byte' },
      source: { sessionId: id, callId: null, qc: null, recordedHash: null, verified: false },
    } }
    if (request.kind === 'raster') return { ok: true, value: {
      kind: 'raster', crs, bounds, validMask: 'AQ==', coverage: 'valid', band: 1, bands: [1],
      image: 'data:image/png;base64,AA==', histogram: [[1]], scienceStatus: 'UNKNOWN',
      bandStats: [{ band: 1, counts: [1], range: [1, 1], validPixels: 1, noData: null }],
      sampledWidth: 1, sampledHeight: 1, dataType: 'Byte', noData: null, range: null, overviews: 0,
    } }
    throw new Error(`Unexpected read: ${request.kind}`)
  }
  vi.stubGlobal('PointerEvent', MouseEvent)
  const setItem = vi.spyOn(Storage.prototype, 'setItem')
  const signal = new AbortController()
  const ui = render(<DatasetPane sessionId={sessionId} path={path} signal={signal.signal}
    inspect={inspect} attach={vi.fn()} t={key => en[key]} />)
  onTestFinished(() => {
    ui.unmount()
    signal.abort()
    clearGisViewState(sessionId, path)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  fireEvent.change(await ui.findByTestId('gis-overlay-path'), { target: { value: 'after.tif' } })
  fireEvent.click(ui.getByTestId('gis-overlay-add'))
  const slider = await ui.findByRole('slider', { name: en.swipePosition })
  const stage = ui.getByTestId('gis-raster-stage')
  vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 0, 100, 100))
  slider.setPointerCapture = () => {}
  const savedPosition = () => restoreGisViewState(sessionId, path, revision)?.swipePos
  expect(savedPosition()).toBe(50)
  setItem.mockClear()

  fireEvent.pointerDown(slider)
  fireEvent.pointerMove(slider, { clientX: 63 })
  fireEvent.pointerMove(slider, { clientX: 76 })
  expect(slider.getAttribute('aria-valuenow')).toBe('66')
  expect(setItem).not.toHaveBeenCalled()
  fireEvent.pointerUp(slider)
  expect(setItem).toHaveBeenCalledOnce()
  expect(savedPosition()).toBe(66)

  fireEvent.pointerDown(slider)
  fireEvent.pointerMove(slider, { clientX: 200 })
  fireEvent.pointerCancel(slider)
  expect(setItem).toHaveBeenCalledOnce()
  expect(savedPosition()).toBe(66)
  fireEvent.keyDown(slider, { key: 'ArrowLeft' })
  expect(savedPosition()).toBe(90)
  act(() => {
    for (let i = 0; i < 19; i++) fireEvent.keyDown(slider, { key: 'ArrowLeft' })
  })
  expect(slider.getAttribute('aria-valuenow')).toBe('5')
  expect(savedPosition()).toBe(5)
  fireEvent.keyDown(slider, { key: 'ArrowRight' })
  expect(savedPosition()).toBe(10)
})

it('measures map CPU time and redraws for capped pan, zoom and swipe bursts', () => {
  const width = 640
  const height = 420
  const bounds = { west: 0, south: 0, east: 640, north: 420 }
  const features = Array.from({ length: 144 }, (_, index) => ({
    id: String(index),
    properties: { category: index % 5 },
    shapes: [{
      kind: index % 3 === 0 ? 'polygon' as const : 'line' as const,
      paths: [Array.from({ length: index < 20 ? 29 : 30 }, (_, vertex) => {
        const angle = vertex * 2 * Math.PI / 30
        const cx = 22 + (index % 12) * 52
        const cy = 17 + Math.floor(index / 12) * 35
        return [cx + Math.cos(angle) * (18 + vertex % 4), cy + Math.sin(angle) * (12 + vertex % 3)]
      })],
    }],
  }))
  const layers: MapLayerSpec[] = [
    { id: 'primary', label: 'Primary', features: features.slice(0, 72), visible: true, opacity: 1, palette: 'categorical', bounds },
    { id: 'overlay', label: 'Overlay', features: features.slice(72), visible: true, opacity: 0.75, palette: 'coral', bounds },
  ]
  const work = { redraws: 0, vertices: 0, blits: 0 }
  const makeContext = (canvas: HTMLCanvasElement) => {
    const ctx: Partial<CanvasRenderingContext2D> = {
      setTransform() {}, save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {}, fill() {},
      stroke() {}, rect() {}, clip() {}, clearRect() {}, measureText: measureLabel, fillText() {},
      fillRect() { if (canvas.isConnected) work.redraws++ },
      drawImage() { work.blits++ },
    }
    return ctx as CanvasRenderingContext2D
  }
  const contexts = new WeakMap<HTMLCanvasElement, CanvasRenderingContext2D>()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    const ctx = contexts.get(this) ?? makeContext(this)
    contexts.set(this, ctx)
    return ctx
  })
  vi.spyOn(HTMLCanvasElement.prototype, 'clientWidth', 'get').mockReturnValue(width)
  vi.spyOn(HTMLCanvasElement.prototype, 'clientHeight', 'get').mockReturnValue(height)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, width, height))
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('Path2D', class {
    moveTo() { work.vertices++ }
    lineTo() { work.vertices++ }
    closePath() {}
  })
  vi.stubGlobal('PointerEvent', MouseEvent)
  vi.stubGlobal('devicePixelRatio', 2)
  const flushFrame = mockAnimationFrames()
  onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

  const props = { crs: 'EPSG:3857', layers, baseBounds: bounds, selectedFid: null, highlightedFeature: null,
    highlightedBounds: null, focusBounds: null, focusNonce: 0, t: (key: keyof typeof en) => en[key] }
  const frames = 36
  const warmup = 6
  const inputsPerFrame = 6
  const results = []
  for (const action of ['pan', 'zoom', 'swipe'] as const) {
    function Scenario() {
      const [position, setPosition] = useState(50)
      return <MapView {...props} compareMode={action === 'swipe' ? 'swipe' : 'overlay'}
        swipePos={position} onSwipePosChange={setPosition} />
    }
    const ui = render(<Scenario />)
    try {
      const canvas = ui.getByTestId('gis-map-stage').querySelector('canvas')!
      const target = action === 'swipe' ? ui.getByTestId('gis-swipe-divider') : canvas
      target.setPointerCapture = () => {}
      flushFrame(0)
      if (action !== 'zoom') fireEvent.pointerDown(target, { clientX: 240, clientY: 135 })
      const times: number[] = []
      for (let frame = 0; frame < frames + warmup; frame++) {
        if (frame === warmup) Object.assign(work, { redraws: 0, vertices: 0, blits: 0 })
        const start = performance.now()
        for (let input = 0; input < inputsPerFrame; input++) {
          const sample = frame * inputsPerFrame + input
          if (action === 'zoom') {
            fireEvent.wheel(canvas, { clientX: 267, clientY: 193, deltaY: frame % 2 === 0 ? -1 : 1 })
          } else {
            fireEvent.pointerMove(target, { clientX: 245 + (sample % 60) * 5, clientY: 140 + (sample % 24) * 4 })
          }
        }
        flushFrame((frame + 1) * 1000 / 60)
        if (frame >= warmup) times.push(performance.now() - start)
      }
      if (action !== 'zoom') fireEvent.pointerUp(target)
      expect(work.redraws).toBe(frames)
      expect(work.vertices).toBe(action === 'swipe' ? 0 : 4300 * frames)
      expect(work.blits).toBe(action === 'swipe' ? 2 * frames : 0)
      const sorted = times.toSorted((a, b) => a - b)
      results.push({
        action, frames, inputsPerFrame, ...work,
        meanMs: Number((times.reduce((total, time) => total + time, 0) / frames).toFixed(3)),
        p95Ms: Number(sorted[Math.ceil(frames * 0.95) - 1]?.toFixed(3)),
        samplesMs: times.map(time => Number(time.toFixed(3))),
      })
    } finally {
      ui.unmount()
    }
  }
  const output = process.env.DSH_MAP_PERF_OUTPUT
  if (output) writeFileSync(output, JSON.stringify(results, null, 2) + '\n')
})
