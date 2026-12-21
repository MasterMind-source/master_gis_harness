// @vitest-environment jsdom
import { act, fireEvent, render } from '@testing-library/react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError, type RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { PreviewWindow, SelectionIntent, SelectionResult } from '../src/types.ts'
import { SelectionButton } from '../src/client/AttachSelection.tsx'
import { selectionAttacher, type AttachSelection } from '../src/client/attach-selection.ts'
import { en, zh, type GisKey } from '../src/client/locales.ts'

const sessionId = 'session-preview' as SessionId
const sha256 = 'a'.repeat(64)
const vector = { kind: 'vector', path: 'roads.gpkg', sha256, layer: 0, fids: ['1', '2'] } satisfies SelectionIntent
const signal = new AbortController().signal
const hostDetail = '/private/host/workspace/preview.gpkg\n    at readSelection (worker.js:30:7)'

it('passes only the original nonce to the draft after confirmation and displays the Host deadline', async () => {
  vi.useFakeTimers()
  onTestFinished(() => { vi.useRealTimers() })
  const expiresAt = Date.now() + 2500
  const nonce = 'issued-selection-nonce'
  const mint = vi.fn(async (): Promise<RemoteResult<SelectionResult>> => ({ ok: true, value: { ok: true, nonce, expiresAt } }))
  const add = vi.fn(() => true)
  const attach = vi.fn(selectionAttacher(mint, () => add))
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
  const attach = selectionAttacher(mint, () => add)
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
  const attach = selectionAttacher(async () => ({ ok: false, error }), () => add)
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
  const attach = selectionAttacher(mint, () => add)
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
