// @vitest-environment jsdom
import { act, fireEvent, render } from '@testing-library/react'
import type { DraftAttachmentId, InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError, type RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { PreviewWindow, SelectionIntent, SelectionResult } from '../src/types.ts'
import { SelectionButton } from '../src/client/AttachSelection.tsx'
import { DatasetPane, type InspectDataset } from '../src/client/DatasetPane.tsx'
import { selectionAttacher, type AttachSelection } from '../src/client/attach-selection.ts'
import { en, zh, type GisKey } from '../src/client/locales.ts'

const sessionId = 'session-preview' as SessionId
const sha256 = 'a'.repeat(64)
const vector = { kind: 'vector', path: 'roads.gpkg', sha256, layer: 0, fids: ['1', '2'] } satisfies SelectionIntent
const signal = new AbortController().signal
const hostDetail = '/private/host/workspace/preview.gpkg\n    at readSelection (worker.js:30:7)'

it('re-signs details for the checked FIDs across table pages and clears them on a layer change', async () => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })
  const revision = 'b'.repeat(64)
  const layer = { name: 'roads', crs: 'EPSG:4326', crsKnown: true, geometry: 'Line String',
    comparable: true, units: { kind: 'geographic' as const },
    featureCount: 26, indexed: true, bounds: null }
  const inspect: InspectDataset = async (_sessionId, path, request) => {
    if (request.kind === 'metadata') return { ok: true, value: {
      kind: 'metadata', schemaVersion: 2, sha256, name: path, revision, format: 'GPKG', bytes: 100,
      layers: [layer, { ...layer, name: 'bridges' }], totalLayers: 2, raster: null,
      scienceStatus: 'UNKNOWN', source: { sessionId, callId: null, qc: null, recordedHash: null, verified: false },
    } }
    if (request.kind === 'vector-attributes') return { ok: true, value: {
      kind: request.kind, fields: [], totalFields: 0, totalRows: 26, more: request.offset === 0,
      rows: (request.offset === 0 ? ['1', '2'] : ['26']).map(id => ({ id, values: [] })),
    } }
    if (request.kind === 'vector-viewport') return { ok: true, value: {
      kind: request.kind, features: [], crs: layer.crs, bounds: null, renderedFeatures: 0, vertices: 0, sampleLimited: false,
    } }
    throw new Error('Unexpected preview request')
  }
  const expiresAt = Date.now() + 30_000
  const version = 'c'.repeat(64)
  const firstPage = { version, offset: 0 }
  const nextPage = { version, offset: 1 }
  const mint = vi.fn<Parameters<typeof selectionAttacher>[1]>()
    .mockResolvedValueOnce({ ok: true, value: { ok: true, nonce: 'summary', expiresAt, detailReference: firstPage } })
    .mockResolvedValueOnce({ ok: true, value: { ok: true, nonce: 'page-one', expiresAt, detailReference: nextPage } })
    .mockResolvedValueOnce({ ok: true, value: { ok: true, nonce: 'page-two', expiresAt } })
  const add = vi.fn((_id: SessionId, _label: string, _nonce: string) => true)
  const attach = vi.fn(selectionAttacher(sessionId, mint, () => add))
  const ui = render(<DatasetPane {...{ sessionId, signal, inspect, attach }} path={vector.path} t={key => en[key]} />)
  onTestFinished(() => { ui.unmount(); sessionStorage.clear() })
  const first = await ui.findByRole('checkbox', { name: 'FID 1' })
  fireEvent.click(first)
  fireEvent.click(ui.getByRole('checkbox', { name: 'FID 2' }))
  fireEvent.click(first)
  fireEvent.click(ui.getByRole('button', { name: en.next }))
  fireEvent.click(await ui.findByRole('checkbox', { name: 'FID 26' }))
  expect(ui.getByText('2D map · 2 features selected')).toBeTruthy()
  await act(async () => { fireEvent.click(ui.getByRole('button', { name: en.attachSelection })) })
  expect(attach).toHaveBeenCalledExactlyOnceWith(sessionId, { ...vector, fids: ['2', '26'], revision },
    'roads.gpkg / roads · 2 features selected', expect.any(AbortSignal))
  const selected = { ...vector, fids: ['2', '26'], revision }
  for (const detail of [firstPage, nextPage]) {
    const name = en.selectionDetailsFrom.replace('{start}', String(detail.offset + 1))
    await act(async () => { fireEvent.click(ui.getByRole('button', { name })) })
    expect(mint).toHaveBeenLastCalledWith(sessionId, { ...selected, detail }, expect.any(AbortSignal))
  }
  expect(add.mock.calls.map(call => call[2])).toEqual(['summary', 'page-one', 'page-two'])
  expect(ui.queryByRole('button', { name: /Attach details/u })).toBeNull()
  expect(ui.container.textContent).not.toContain(version)
  fireEvent.change(ui.getByTestId('gis-layer-select'), { target: { value: '1' } })
  await ui.findByRole('checkbox', { name: 'FID 1' })
  expect(ui.queryByRole('button', { name: en.attachSelection })).toBeNull()
})

it('passes only the original nonce to the draft after confirmation and displays the Host deadline', async () => {
  vi.useFakeTimers()
  onTestFinished(() => { vi.useRealTimers() })
  const expiresAt = Date.now() + 2500
  const nonce = 'issued-selection-nonce'
  const mint = vi.fn(async (): Promise<RemoteResult<SelectionResult>> => ({ ok: true, value: { ok: true, nonce, expiresAt } }))
  const add = vi.fn(() => true)
  const attach = vi.fn(selectionAttacher(sessionId, mint, () => add))
  const onReselect = vi.fn()
  const ui = render(<SelectionButton {...{ sessionId, attach, signal, onReselect }} intent={vector} label="roads" t={key => zh[key]} />)
  onTestFinished(() => { ui.unmount() })
  fireEvent.click(ui.getByText(zh.selectionSuggestions))
  expect(mint).not.toHaveBeenCalled()
  expect(add).not.toHaveBeenCalled()
  await act(async () => { fireEvent.click(ui.getByRole('button', { name: zh.attachSelection })) })
  expect(mint).toHaveBeenCalledExactlyOnceWith(sessionId, vector, expect.any(AbortSignal))
  expect(add).toHaveBeenCalledExactlyOnceWith(sessionId, 'roads', nonce)
  await expect(attach.mock.results[0]?.value).resolves.toEqual({ ok: true, expiresAt })
  expect(ui.getByText('剩余有效时间 0:03')).toBeTruthy()
  expect(ui.container.textContent).not.toContain(nonce)
  await act(async () => { await vi.advanceTimersByTimeAsync(2500) })
  expect(ui.getByRole('alert').textContent).toBe(zh.selectionDraftExpired)
  expect(ui.queryByRole('button', { name: zh.attachSelection })).toBeNull()
  fireEvent.click(ui.getByRole('button', { name: zh.selectionReselect }))
  expect(onReselect).toHaveBeenCalledTimes(1)
  expect(add).toHaveBeenCalledTimes(1)
})

it('refuses a receipt arriving at its deadline and lets the user clear it in one click', async () => {
  const mint = async (): Promise<RemoteResult<SelectionResult>> => ({
    ok: true, value: { ok: true, expiresAt: Date.now(), nonce: 'expired-receipt' },
  })
  const add = vi.fn(() => true)
  const attach = selectionAttacher(sessionId, mint, () => add)
  const onReselect = vi.fn()
  const ui = render(<SelectionButton {...{ sessionId, attach, signal, onReselect }} intent={vector} label="roads" t={key => en[key]} />)
  onTestFinished(() => { ui.unmount() })
  await act(async () => { fireEvent.click(ui.getByRole('button', { name: en.attachSelection })) })
  expect(ui.getByRole('alert').textContent).toBe(en.selectionExpired)
  fireEvent.click(ui.getByRole('button', { name: en.selectionReselect }))
  expect(onReselect).toHaveBeenCalledTimes(1)
  expect(add).not.toHaveBeenCalled()
})

it.each([
  { error: new RemoteError('gateway/lookup-not-found', hostDetail, { endpoint: 'gisDataPreview/mintSelection' }), message: 'selectionSessionDenied' },
  { error: new RemoteError('gateway/bad-request', hostDetail, {}), message: 'selectionInvalidGeometry' },
  { error: new RemoteError('gateway/internal', hostDetail, {}), message: 'attachFailed' },
] as const)('shows $message without exposing the Gateway diagnostic', async ({ error, message }) => {
  const add = vi.fn(() => true)
  const attach = selectionAttacher(sessionId, async () => ({ ok: false, error }), () => add)
  const ui = render(<SelectionButton {...{ sessionId, attach, signal }} intent={vector} onReselect={vi.fn()} label="roads" t={key => zh[key]} />)
  onTestFinished(() => { ui.unmount() })
  await act(async () => { fireEvent.click(ui.getByRole('button', { name: zh.attachSelection })) })
  expect(ui.getByRole('alert').textContent).toBe(zh[message])
  expect(ui.container.textContent).not.toMatch(/\/private\/host|worker\.js/u)
  expect(add).not.toHaveBeenCalled()
})

it('reports a stale selection and drops receipts for cancelled requests before touching the draft', async () => {
  const controller = new AbortController()
  const add = vi.fn(() => true)
  const mint = vi.fn<() => Promise<RemoteResult<SelectionResult>>>()
    .mockResolvedValueOnce({ ok: true, value: { ok: false, code: 'STALE' } })
    .mockImplementationOnce(async () => {
      controller.abort()
      return { ok: true, value: { ok: true, nonce: 'obsolete', expiresAt: Date.now() + 1000 } }
    })
  const attach = selectionAttacher(sessionId, mint, () => add)
  await expect(attach(sessionId, vector, 'roads', controller.signal)).resolves.toEqual({ ok: false, code: 'STALE' })
  await expect(attach(sessionId, vector, 'roads', controller.signal)).resolves.toEqual({ ok: false, code: 'STALE' })
  expect(add).not.toHaveBeenCalled()
})

const raster = { path: 'grid.tif', sha256, bands: [1], window: null, stretch: { mode: 'minmax' }, noDataMask: 'highlight' } as const
const summaryCases: {
  intent: SelectionIntent
  details: { layer?: string; crs: string; bounds?: PreviewWindow }
  summary: string
  prompts: GisKey[]
}[] = [
  { intent: vector, details: { layer: '道路', crs: 'EPSG:4326' }, summary: '二维地图 · 已选 2 个要素', prompts: ['selectionNearby', 'selectionBuffer'] },
  { intent: { kind: 'raster', left: { ...raster, bands: [1] }, mode: 'single', position: 50 },
    details: { crs: 'EPSG:32654', bounds: { west: 1, south: 2, east: 3, north: 4 } },
    summary: '二维地图 · 栅格范围：(1, 2) 至 (3, 4)', prompts: ['selectionRasterStats', 'selectionRasterOverlay'] },
  { intent: { kind: 'pick', path: 'viewer.html', sha256, objectId: 'tower', pickXyz: [1, 2, 3] },
    details: { crs: 'local-z' }, summary: '三维查看器 · 已选 1 个点，局部坐标（X、Y、Z，米）：1.000, 2.000, 3.000',
    prompts: ['selectionElevation', 'selectionProfile'] },
  { intent: { kind: 'qgis', revision: 2, layerId: 'blocks', dataDigest: sha256, fid: 5 },
    details: { layer: '街区', crs: 'EPSG:4326' }, summary: 'QGIS 地图 · 已选 1 个要素', prompts: ['selectionAttributes', 'selectionBuffer'] },
]

it.each(summaryCases)('displays the Chinese $intent.kind summary and example prompts', ({ intent, details, summary, prompts }) => {
  const attach = vi.fn<AttachSelection>()
  const ui = render(<SelectionButton {...{ sessionId, attach, signal, intent, details }} onReselect={vi.fn()} label="selection" t={key => zh[key]} />)
  onTestFinished(() => { ui.unmount() })
  expect(ui.getByText(summary)).toBeTruthy()
  if (details.layer) expect(ui.getByText('图层：' + details.layer)).toBeTruthy()
  expect(ui.getByText('坐标系：' + details.crs)).toBeTruthy()
  fireEvent.click(ui.getByText(zh.selectionSuggestions))
  expect(ui.getAllByRole('listitem').map(item => item.textContent)).toEqual(prompts.map(key => zh[key]))
  expect(attach).not.toHaveBeenCalled()
})

function editableSelection(owner = sessionId) {
  const input: { draft: string; draftRev: number; phase: InputState['phase']; attachmentIds: DraftAttachmentId[] } = {
    draft: '', draftRev: 7, phase: 'plain', attachmentIds: [],
  }
  const actions = {
    captureInsertion: vi.fn(() => ({ start: 0, end: 0, draftRev: input.draftRev })),
    insertText: vi.fn((text: string) => {
      input.draft = text
      input.draftRev++
      return true
    }),
    removeAttachment: vi.fn((id: DraftAttachmentId) => {
      input.attachmentIds = input.attachmentIds.filter(item => item !== id)
    }),
    submit: vi.fn(),
  }
  const mint = vi.fn<Parameters<typeof selectionAttacher>[1]>(async () => ({
    ok: true, value: { ok: true, nonce: 'private-receipt', expiresAt: Date.now() + 60_000 },
  }))
  const add = vi.fn((_id: SessionId, _label: string, _nonce: string) => {
    input.attachmentIds.push('selection' as DraftAttachmentId)
    return true
  })
  const attach = selectionAttacher(owner, mint, () => add, { actions, read: () => input, conflict: 'Draft occupied' })
  const ui = render(<SelectionButton {...{ sessionId, attach, signal }} intent={vector} label="roads"
    details={{ crs: 'EPSG:4326' }} onReselect={vi.fn()} t={key => en[key]} />)
  onTestFinished(() => { ui.unmount() })
  fireEvent.click(ui.getByText(en.selectionSuggestions))
  const click = async (name: string) => { await act(async () => { fireEvent.click(ui.getByRole('button', { name })) }) }
  return { ui, actions, input, mint, add, click }
}

it('adds a localized editable question with the selection and no automatic submission', async () => {
  const { ui, actions, input, add, click } = editableSelection()
  await click(en.selectionBuffer)
  expect(add).toHaveBeenCalledExactlyOnceWith(sessionId, 'roads', 'private-receipt')
  expect(actions.insertText).toHaveBeenCalledExactlyOnceWith(
    [en.selectionBuffer, '2D map · 2 features selected', 'CRS: EPSG:4326'].join('\n'), { start: 0, end: 0, draftRev: 7 })
  expect(input.attachmentIds).toEqual(['selection'])
  expect(input.draft).not.toContain('private-receipt')
  expect(ui.container.textContent).not.toContain('private-receipt')
  expect(actions.submit).not.toHaveBeenCalled()
})

it('preserves unsent text even at offset zero, unrelated attachments, busy drafts and selected text', async () => {
  const { ui, actions, input, mint, click } = editableSelection()
  input.draft = 'unfinished'
  await click(en.selectionNearby)
  expect(input.draft).toBe('unfinished')
  expect(ui.getByRole('alert').textContent).toBe('Draft occupied')
  input.draft = ''
  input.attachmentIds.push('photo' as DraftAttachmentId)
  await click(en.selectionBuffer)
  input.attachmentIds = []
  input.phase = 'sending'
  await click(en.selectionBuffer)
  input.phase = 'plain'
  actions.captureInsertion.mockReturnValueOnce({ draftRev: 7, start: 0, end: 3 })
  await click(en.selectionNearby)
  expect(mint).not.toHaveBeenCalled()
  expect(actions.insertText).not.toHaveBeenCalled()
})

it('refuses a different Session before requesting or forwarding a nonce', async () => {
  const { ui, mint, add, actions, click } = editableSelection('other' as SessionId)
  await click(en.attachSelection)
  await click(en.selectionNearby)
  expect(ui.getByRole('alert').textContent).toBe(en.selectionSessionDenied)
  expect(mint).not.toHaveBeenCalled()
  expect(add).not.toHaveBeenCalled()
  expect(actions.insertText).not.toHaveBeenCalled()
})

it('rejects a changed draft during mint and a refused same-session attachment before inserting text', async () => {
  const { ui, input, mint, add, actions, click } = editableSelection()
  mint.mockImplementationOnce(async () => {
    input.draftRev++
    return { ok: true, value: { ok: true, nonce: 'old', expiresAt: Date.now() + 60_000 } }
  })
  await click(en.selectionNearby)
  expect(add).not.toHaveBeenCalled()
  expect(ui.getByRole('alert').textContent).toBe('Draft occupied')
  add.mockReturnValueOnce(false)
  await click(en.selectionNearby)
  expect(ui.getByRole('alert').textContent).toBe(en.selectionSessionDenied)
  expect(actions.insertText).not.toHaveBeenCalled()
})

it('drops the nonce if the original composer binding disappears during the Host request', async () => {
  const add = vi.fn(() => true)
  let retained = true
  const attach = selectionAttacher(sessionId, async () => {
    retained = false
    return { ok: true, value: { ok: true, nonce: 'stale-session', expiresAt: Date.now() + 60_000 } }
  }, () => retained ? add : undefined)
  await expect(attach(sessionId, vector, 'roads', signal)).resolves.toEqual({ ok: false, code: 'SESSION_DENIED' })
  expect(add).not.toHaveBeenCalled()
})

it('continues with the attached selection and requests another receipt only after its removal', async () => {
  const { actions, input, mint, add, click } = editableSelection()
  await click(en.attachSelection)
  expect(input.draft).toBe('')
  await click(en.selectionNearby)
  expect(input.draft).toContain(en.selectionNearby)
  expect(mint).toHaveBeenCalledTimes(1)
  expect(add).toHaveBeenCalledTimes(1)
  await click(en.selectionBuffer)
  expect(input.draft).toContain(en.selectionNearby)
  input.draft = ''
  input.draftRev++
  input.attachmentIds = []
  await click(en.selectionBuffer)
  expect(mint).toHaveBeenCalledTimes(2)
  expect(input.draft).toContain(en.selectionBuffer)
  expect(actions.submit).not.toHaveBeenCalled()
})

it('removes only a newly attached selection if the editor refuses the question', async () => {
  const { actions, input, ui, click } = editableSelection()
  actions.insertText.mockReturnValue(false)
  await click(en.selectionBuffer)
  expect(input.attachmentIds).toEqual([])
  expect(ui.getByRole('alert').textContent).toBe('Draft occupied')
  await click(en.attachSelection)
  await click(en.selectionBuffer)
  expect(input.attachmentIds).toEqual(['selection'])
  expect(actions.removeAttachment).toHaveBeenCalledTimes(1)
})
