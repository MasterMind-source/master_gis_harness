// @vitest-environment jsdom
import { act, fireEvent, render } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { Pane, type ReadPreview } from '../src/client/Pane.tsx'
import type { AttachSelection } from '../src/client/AttachSelection.tsx'
import { en } from '../src/client/locales.ts'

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
