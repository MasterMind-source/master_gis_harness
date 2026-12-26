// @vitest-environment jsdom
import { act, fireEvent, render } from '@testing-library/react'
import { useState } from 'react'
import { expect, it, vi } from 'vitest'
import { Pane, type ReadPreview } from '../src/client/Pane.tsx'
import type { AttachSelection } from '../src/client/AttachSelection.tsx'
import type { InspectDataset } from '../src/client/DatasetPane.tsx'
import { SwipeDivider } from '../src/client/SwipeDivider.tsx'
import { en } from '../src/client/locales.ts'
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

it('attaches the active raster comparison with its swipe position and band settings', async () => {
  const sessionId = 'raster-preview'
  const path = 'left.tif'
  const otherPath = 'right.tif'
  const leftHash = 'a'.repeat(64)
  const rightHash = 'b'.repeat(64)
  const crs = 'EPSG:4326'
  const inspect = vi.fn<InspectDataset>(async (_sessionId, name, request) => {
    const sha256 = name === path ? leftHash : rightHash
    if (request.kind === 'metadata') return { ok: true, value: {
      kind: 'metadata', schemaVersion: 2, revision: sha256, sha256, name, format: 'GTiff', bytes: 200,
      scienceStatus: 'UNKNOWN', layers: [], totalLayers: 0,
      raster: { width: 8, height: 6, bands: 3, crs, crsKnown: true, resolution: null, noData: null, dataType: 'Byte' },
      source: { sessionId, callId: null, qc: null, recordedHash: null, verified: false },
    } }
    if (request.kind === 'raster') return { ok: true, value: {
      kind: 'raster', crs, bounds: null, bands: request.bands ?? [1], band: request.band ?? 1,
      histogram: [[1]], scienceStatus: 'UNKNOWN', image: 'data:image/png;base64,AA==',
      sampledWidth: 8, sampledHeight: 6, dataType: 'Byte', noData: null, range: null, overviews: 0,
    } }
    throw new Error(`Unexpected read: ${request.kind}`)
  })
  const attach = vi.fn<AttachSelection>().mockResolvedValue({ ok: false, code: 'EXPIRED' })
  const signal = new AbortController().signal
  const navigation = { address: `dsh-resource://file/session/${sessionId}/${path}`, revision: 1 }
  const useTabInfo = () => ({ tab: { navigation, signal, actions: { close: vi.fn() } } })
  const slot = { useTabInfo, inspect, attach, viewer3d: vi.fn(), qgis: vi.fn() }
  const ui = render(<Pane {...slot} read={vi.fn()} t={key => en[key]} />)
  try {
    await ui.findByTestId('gis-band-preview')
    await act(async () => { fireEvent.change(ui.getByTestId('gis-raster-band-mode'), { target: { value: 'rgb' } }) })
    expect(inspect).toHaveBeenLastCalledWith(sessionId, path, expect.objectContaining({
      kind: 'raster', bands: [1, 2, 3], requestId: 'rst-2',
    }), expect.any(AbortSignal))
    fireEvent.change(ui.getByTestId('gis-overlay-path'), { target: { value: otherPath } })
    fireEvent.click(ui.getByTestId('gis-overlay-add'))
    const slider = await ui.findByRole('slider', { name: en.swipePosition })
    expect(inspect).toHaveBeenLastCalledWith(sessionId, otherPath, expect.objectContaining({
      kind: 'raster', bands: [1], targetCrs: crs, requestId: 'orst-3',
    }), expect.any(AbortSignal))
    fireEvent.keyDown(slider, { key: 'ArrowRight' })
    expect(slider.getAttribute('aria-valuenow')).toBe('55')
    const display = { window: null, noDataMask: 'transparent', stretch: { mode: 'percentile', low: 2, high: 98 } }
    await act(async () => { fireEvent.click(ui.getByTestId('gis-attach-selection')) })
    expect(attach).toHaveBeenCalledExactlyOnceWith(sessionId, {
      kind: 'raster', mode: 'swipe', position: 55,
      left: { ...display, path, sha256: leftHash, bands: [1, 2, 3] },
      right: { ...display, path: otherPath, sha256: rightHash, bands: [1] },
    }, `${path} / percentile ↔ ${otherPath}`, expect.any(AbortSignal))
  } finally {
    ui.unmount()
    clearGisViewState(sessionId, path)
  }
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
