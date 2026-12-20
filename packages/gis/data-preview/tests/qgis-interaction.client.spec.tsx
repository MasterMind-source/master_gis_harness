// @vitest-environment jsdom
import { act, fireEvent, render, waitFor } from '@testing-library/react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { QgisPane, type FetchQgis, type InteractQgis } from '../src/client/QgisPane.tsx'
import { en } from '../src/client/locales.ts'
import type { QgisFid, QgisFrame } from '../src/types.ts'

const largeFid = '9007199254740993'
const rows = [
  { fid: 42, values: ['Elm', 20] },
  { fid: largeFid, values: ['Broadway', 30] },
]
const makeFrame = (projectRevision: number): QgisFrame => ({
  projectRevision, requestSeq: 100 + projectRevision, png: 'iVBORw0KGgo=', sha256: 'b'.repeat(64), selection: null,
  layers: [{ layerId: 'roads', dataDigest: 'a'.repeat(64) }],
  interaction: { width: 160, height: 80, extent: [10, 20, 50, 40], layers: [
    { layerId: 'roads', kind: 'vector', visible: true, name: 'Roads' },
    { layerId: 'elevation', kind: 'raster', visible: true, name: 'Elevation' },
  ] },
})

function setup() {
  let revision = 8
  let selected: QgisFid[] = []
  let matchedCount = 65
  const fetchFrame = vi.fn<FetchQgis>(async () => ({ ok: true, frame: makeFrame(revision) }))
  const interact = vi.fn<InteractQgis>(async (_sessionId, _path, _frame, command) => {
    const { layerId } = command
    if (command.action === 'query_attributes') {
      const filtered = command.selectedOnly ? rows.filter(row => selected.includes(row.fid)) : rows
      return { ok: true, result: {
        action: command.action, projectRevision: revision, layerId, selectedFids: selected,
        filteredCount: command.selectedOnly ? selected.length : matchedCount, totalCount: matchedCount,
        columns: [{ name: 'name', type: 'text' }, { name: 'score', type: 'integer' }], rows: filtered,
      } }
    }
    if (command.action === 'set_layer_filter' && command.expression === 'invalid()') return { ok: false, code: 'INVALID_EXPRESSION' }
    const frame = makeFrame(++revision)
    if (command.action === 'set_layer_style') {
      return { ok: true, result: { action: command.action, layerId, opacity: command.opacity ?? 1, projectRevision: revision }, frame }
    }
    if (command.action === 'set_layer_filter') {
      matchedCount = command.expression === null ? 65 : 1
      return { ok: true, result: { ...command, matchedCount, projectRevision: revision }, frame }
    }
    selected = command.mode === 'clear' ? [] : 'point' in command ? [largeFid] : 'bbox' in command ? [42, largeFid]
      : [42].filter(fid => !selected.includes(fid))
    return { ok: true, result: {
      action: command.action, layerId, projectRevision: revision,
      selectedFids: selected, selectedCount: selected.length, selectedExtent: null,
    }, frame }
  })
  const signal = new AbortController()
  const sessionId = SessionId('studio-owner')
  const ui = render(<QgisPane {...{ sessionId, fetchFrame, interact }} path="map.qgz" signal={signal.signal}
    attach={vi.fn()} t={key => en[key]} />)
  onTestFinished(() => { signal.abort(); ui.unmount(); vi.restoreAllMocks() })
  const canvas = () => ui.getByTitle(en.map) as HTMLIFrameElement
  const set = (label: string, value: string) => fireEvent.change(ui.getByLabelText(label), { target: { value } })
  const dispatch = (patch: object) => {
    const viewer = canvas()
    const source = viewer.contentWindow
    if (!source) throw new Error('Missing map viewer')
    const post = vi.spyOn(source, 'postMessage')
    fireEvent.load(viewer)
    const boot: unknown = post.mock.calls.at(-1)?.[0]
    const payload = /const hit = (.+)/u.exec(viewer.srcdoc)?.[1]
    if (!payload || !boot || typeof boot !== 'object') throw new Error('Missing viewer credentials')
    const hit = JSON.parse(payload) as object
    const send = (changes: object = {}) => fireEvent(window, new MessageEvent('message', {
      origin: 'null', source, data: { ...hit, ...boot, ...patch, ...changes },
    }))
    return send
  }
  const expectCommand = (command: object, projectRevision = 8) => {
    expect(interact).toHaveBeenCalledWith(
      sessionId, 'map.qgz', { projectRevision, requestSeq: 100 + projectRevision }, command, expect.any(AbortSignal),
    )
  }
  return { ui, interact, expectCommand, canvas, set, dispatch }
}

it('sends whitelisted ramp, classification and fractional opacity and replaces the map at the new revision', async () => {
  const { ui, set, expectCommand, canvas } = setup()
  await ui.findByText('Elm')
  fireEvent.click(ui.getByText(en.qgisLayerStyle))
  set(en.qgisRamp, 'rdylgn')
  set(en.qgisClassification, 'graduated')
  set(en.qgisField, 'score')
  set(en.qgisMethod, 'jenks')
  set(en.qgisClasses, '7')
  set(en.opacity, '35')
  const before = canvas().srcdoc
  fireEvent.click(ui.getByRole('button', { name: en.qgisApplyStyle }))
  await waitFor(() => { expect(canvas().srcdoc).not.toBe(before) })
  expectCommand({ action: 'set_layer_style', layerId: 'roads', colorRamp: 'rdylgn', opacity: 0.35,
    classification: { kind: 'graduated', field: 'score', method: 'jenks', classes: 7 } })

  set(en.qgisClassification, 'categorized')
  set(en.qgisField, 'name')
  fireEvent.click(ui.getByRole('button', { name: en.qgisApplyStyle }))
  expectCommand({
    action: 'set_layer_style', layerId: 'roads', colorRamp: 'rdylgn', classification: { kind: 'categorized', field: 'name' },
  }, 9)
  await waitFor(() => { expect((ui.getByLabelText(en.currentLayer) as HTMLSelectElement).disabled).toBe(false) })
  set(en.currentLayer, 'elevation')
  expect(ui.queryByLabelText(en.qgisSubset)).toBeNull()
  fireEvent.click(ui.getByText(en.qgisLayerStyle))
  set(en.qgisClassification, 'single')
  set(en.band, '2')
  fireEvent.click(ui.getByRole('button', { name: en.qgisApplyStyle }))
  await waitFor(() => {
    expectCommand({ action: 'set_layer_style', layerId: 'elevation', classification: { kind: 'single', band: 2 } }, 10)
  })
})

it('applies and clears subsets, reports matches and keeps the accepted map on an invalid expression', async () => {
  const { ui, set, expectCommand, canvas } = setup()
  await ui.findByText(en.qgisMatched + ' 65')
  set(en.qgisSubset, '  score >= 30  ')
  fireEvent.click(ui.getByRole('button', { name: en.qgisApplyFilter }))
  expectCommand({ action: 'set_layer_filter', layerId: 'roads', expression: 'score >= 30' })
  await ui.findByText(en.qgisMatched + ' 1')
  const accepted = canvas().srcdoc

  set(en.qgisSubset, 'invalid()')
  fireEvent.click(ui.getByRole('button', { name: en.qgisApplyFilter }))
  expect((await ui.findByRole('alert')).textContent).toContain('INVALID_EXPRESSION')
  expect(ui.getByLabelText(en.qgisSubset).getAttribute('aria-invalid')).toBe('true')
  expect(canvas().srcdoc).toBe(accepted)
  expect(ui.getByText(en.qgisMatched + ' 1')).toBeTruthy()

  fireEvent.click(ui.getByRole('button', { name: en.qgisClearFilter }))
  expectCommand({ action: 'set_layer_filter', layerId: 'roads', expression: null }, 9)
  await ui.findByText(en.qgisMatched + ' 65')
  expect(ui.queryByRole('alert')).toBeNull()
  expect((ui.getByLabelText(en.qgisSubset) as HTMLInputElement).value).toBe('')
})

it('pages and sorts attributes at the displayed revision', async () => {
  const { ui, set, expectCommand } = setup()
  await ui.findByText('Elm')
  const query = { action: 'query_attributes', layerId: 'roads', offset: 0, limit: 25, selectedOnly: false }
  expectCommand(query)
  fireEvent.click(ui.getByRole('button', { name: en.next }))
  expectCommand({ ...query, offset: 25 })
  set(en.qgisRowsPerPage, '10')
  expectCommand({ ...query, limit: 10 })
  fireEvent.click(ui.getByRole('button', { name: 'score' }))
  expectCommand({ ...query, limit: 10, orderBy: { field: 'score', direction: 'asc' } })
  fireEvent.click(ui.getByRole('button', { name: 'score' }))
  const descending = { ...query, limit: 10, orderBy: { field: 'score', direction: 'desc' } }
  expectCommand(descending)
  expect(ui.getByRole('columnheader', { name: 'score' }).getAttribute('aria-sort')).toBe('descending')
  const go = ui.getByRole('button', { name: en.qgisGoToOffset }) as HTMLButtonElement
  await waitFor(() => { expect(go.disabled).toBe(false) })
  set(en.qgisOffset, '32')
  fireEvent.click(go)
  expectCommand({ ...descending, offset: 32 })
})

it('syncs row toggles, authenticated point and box selections, selected-only pages and clear', async () => {
  const { ui, interact, expectCommand, canvas, dispatch } = setup()
  const row = await ui.findByText('Elm')
  const before = canvas().srcdoc
  fireEvent.click(row)
  expectCommand({ action: 'select_features', layerId: 'roads', mode: 'toggle', fids: [42] })
  await ui.findByText(en.qgisSelected + ' 1')
  expect(canvas().srcdoc).not.toBe(before)
  const checked = (fid: QgisFid) => {
    const checkbox = ui.getByRole('checkbox', { name: String(fid) }) as HTMLInputElement
    return checkbox.checked
  }
  expect(checked(42)).toBe(true)

  const point = dispatch({ type: 'gis-qgis-pixel', x: 40, y: 20 })
  const calls = interact.mock.calls.length
  point({ proof: 'other' })
  point({ requestSeq: 108 })
  expect(interact).toHaveBeenCalledTimes(calls)
  await act(async () => { point() })
  expectCommand({ action: 'select_features', layerId: 'roads', mode: 'replace', point: { x: 20, y: 35, tolerance: 1 } }, 9)
  await waitFor(() => { expect(checked(largeFid)).toBe(true) })
  expect(checked(42)).toBe(false)

  fireEvent.click(ui.getByLabelText(en.qgisSelectedOnly))
  expectCommand({ action: 'query_attributes', layerId: 'roads', offset: 0, limit: 25, selectedOnly: true }, 10)
  await waitFor(() => { expect(ui.queryByText('Elm')).toBeNull() })
  const box = dispatch({ type: 'gis-qgis-box', x: 40, y: 20, right: 120, bottom: 60 })
  await act(async () => { box() })
  expectCommand({ action: 'select_features', layerId: 'roads', mode: 'replace', bbox: [20, 25, 40, 35] }, 10)
  await ui.findByText(en.qgisSelected + ' 2')
  expect(checked(42)).toBe(true)
  expect(checked(largeFid)).toBe(true)

  fireEvent.click(ui.getByRole('button', { name: en.qgisClearSelection }))
  expectCommand({ action: 'select_features', layerId: 'roads', mode: 'clear' }, 11)
  await ui.findByText(en.qgisSelected + ' 0')
  expect(ui.queryByText('Elm')).toBeNull()
})
