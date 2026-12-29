// @vitest-environment jsdom
import { fireEvent, render, waitFor } from '@testing-library/react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { QgisPane, type ManageQgis } from '../src/client/QgisPane.tsx'
import { en } from '../src/client/locales.ts'
import type { QgisDraftIdentity, QgisFrame, QgisLayoutItem, QgisProject, QgisProjectResult } from '../src/types.ts'

const first = {
  path: 'main.qgz', title: 'Main map', projectId: 'main', projectRevision: 7, leaseGeneration: 1,
  sha256: 'a'.repeat(64), dirty: false, draftRecovery: { available: false },
  layers: [
    { layerId: 'main-layer', kind: 'raster', visible: true, name: 'Main map layer' },
    { layerId: 'alternate', kind: 'raster', visible: true, name: 'Alternate' },
  ],
  layouts: [{ layoutId: 'sheet', name: 'Sheet' }, { layoutId: 'inset', name: 'Inset' }],
} satisfies QgisProject
const second = {
  ...first, path: 'maps/next.qgs', title: 'Next map', projectId: 'next', projectRevision: 20, leaseGeneration: 2, layouts: [],
} satisfies QgisProject
const geometry = { type: 1, xMm: 10, yMm: 20, widthMm: 100, heightMm: 50, rotation: 0, visible: true }
const items: QgisLayoutItem[] = [
  { ...geometry, itemId: 'label', name: 'Heading', kind: 'label', text: 'Before', fontSize: 10 },
  { ...geometry, itemId: 'map', name: 'Main frame', kind: 'map', scale: 1000, extent: [1, 2, 3, 4] },
  { ...geometry, itemId: 'legend', name: 'Map legend', kind: 'legend', title: 'Old legend' },
  { ...geometry, itemId: 'scale', name: 'Map scale', kind: 'scalebar', title: 'km' },
]
const draftGuard = { projectDigest: first.sha256, revision: 5, lease: 1 } satisfies QgisDraftIdentity

function fromProject(project: QgisProject): QgisFrame {
  return {
    projectRevision: project.projectRevision, requestSeq: project.projectRevision + 100,
    png: 'iVBORw0KGgo=', sha256: project.sha256, selection: null,
    layers: [],
    interaction: { width: 160, height: 80, extent: [10, 20, 50, 40], dirty: project.dirty, layers: [
      { layerId: 'main-layer', kind: 'raster', visible: true, name: project.title + ' layers' },
      { layerId: 'alternate', kind: 'raster', visible: true, name: 'Alternate' },
    ] },
  }
}

function setup(manage: ManageQgis) {
  const sessionId = SessionId('studio-owner')
  const controller = new AbortController()
  const calls = vi.fn(manage)
  const ui = render(<QgisPane sessionId={sessionId} path={first.path} signal={controller.signal} manage={calls}
    fetchFrame={vi.fn()} interact={vi.fn()} attach={vi.fn()} t={key => en[key]} />)
  onTestFinished(() => { controller.abort(); ui.unmount() })
  const expectRequest = (request: object) => {
    expect(calls).toHaveBeenCalledWith(sessionId, request, expect.any(AbortSignal))
  }
  const set = (label: string, value: string) => fireEvent.change(ui.getByLabelText(label), { target: { value } })
  const getSelect = (label: string) => ui.getByLabelText(label) as HTMLSelectElement
  return { ui, calls, set, getSelect, expectRequest }
}

const list = {
  ok: true, kind: 'projects', projects: [first.path, second.path], truncated: false,
  code: 'QGIS_VIEWER_UNAVAILABLE', fallbackMode: 'mode-b',
} satisfies QgisProjectResult

it('offers approved projects when closed and explains how to use Mode B without the desktop viewer', async () => {
  const { ui, getSelect } = setup(async (_id, request) => request.action === 'list_projects' ? list
    : { ok: true, kind: 'project', project: null, frame: null, code: 'NO_QGIS_PROJECT' })
  await ui.findByText(en.qgisNoActiveProject)
  expect((await ui.findByText(en.qgisModeAFallback)).textContent).toMatch(/Mode B.*offscreen PyQGIS/u)
  expect(getSelect(en.qgisProject).disabled).toBe(false)
  expect(ui.queryByRole('alert')).toBeNull()
})

it('explains a workspace refusal without suggesting a render', async () => {
  const { ui } = setup(async () => ({ ok: false, code: 'UNTRUSTED_WORKSPACE' }))
  expect((await ui.findByRole('alert')).textContent).toContain(en.qgisUntrustedWorkspace)
  expect(ui.queryByText(en.qgisUnavailable)).toBeNull()
  expect(ui.queryByText(en.loading)).toBeNull()
})

it('inspects layouts and updates geometry, label, map, legend and scale bar properties', async () => {
  let project: QgisProject = first
  let png = 'iVBORw0KGgo='
  const { ui, set, getSelect, expectRequest } = setup(async (_id, request) => {
    switch (request.action) {
      case 'list_projects': return list
      case 'status': return { ok: true, kind: 'project', project, frame: fromProject(project) }
      case 'inspect_layout': return { ok: true, kind: 'layout', items: request.layoutId === 'sheet' ? items : items.slice(1), png }
      case 'update_layout_item':
        project = { ...project, dirty: true, projectRevision: project.projectRevision + 1 }
        png += 'A'
        return { ok: true, kind: 'project', project, frame: fromProject(project) }
      default: throw new Error('Unexpected request')
    }
  })
  const summary = await ui.findByText(en.qgisPrintLayouts)
  fireEvent.click(summary)
  const defaultGuard = { projectId: first.projectId, leaseGeneration: 1, projectRevision: 7 }
  await ui.findByAltText(en.qgisLayoutPreview)
  expectRequest({ action: 'inspect_layout', layoutId: 'sheet', guard: defaultGuard })
  expect((ui.getByLabelText(en.qgisLabelText) as HTMLInputElement).value).toBe('Before')
  set(en.qgisX, '25')
  set(en.qgisY, '-5')
  set(en.qgisWidth, '150')
  set(en.qgisHeight, '60')
  set(en.qgisRotation, '90')
  set(en.qgisFontSize, '14')
  set(en.qgisLabelText, 'After')
  fireEvent.click(ui.getByLabelText(en.qgisVisible))
  const apply = () => fireEvent.click(ui.getByRole('button', { name: en.qgisApplyLayout }))
  apply()
  expectRequest({ action: 'update_layout_item', layoutId: 'sheet', itemId: 'label', guard: defaultGuard,
    changes: { xMm: 25, yMm: -5, widthMm: 150, heightMm: 60, rotation: 90, fontSize: 14, text: 'After', visible: false } })
  await waitFor(() => { expect(ui.getByAltText(en.qgisLayoutPreview).getAttribute('src')).toContain('iVBORw0KGgo=A') })
  expectRequest({ action: 'inspect_layout', layoutId: 'sheet', guard: { ...defaultGuard, projectRevision: 8 } })

  await waitFor(() => { expect(getSelect(en.qgisLayoutItem).disabled).toBe(false) })
  set(en.qgisLayoutItem, 'map')
  set(en.qgisScale, '1000000001')
  apply()
  expect((await ui.findByRole('alert')).textContent).toContain(en.qgisInvalidLayout)
  set(en.qgisScale, '2500')
  apply()
  expectRequest({ action: 'update_layout_item', layoutId: 'sheet', itemId: 'map', guard: { ...defaultGuard, projectRevision: 8 },
    changes: { scale: 2500 } })
  await waitFor(() => { expect(getSelect(en.qgisLayoutItem).disabled).toBe(false) })
  set(en.qgisMapAdjustment, 'extent')
  set(en.qgisWest, '-30')
  set(en.qgisSouth, '-20')
  set(en.qgisEast, '30')
  set(en.qgisNorth, '20')
  apply()
  expectRequest({ action: 'update_layout_item', layoutId: 'sheet', itemId: 'map', guard: { ...defaultGuard, projectRevision: 9 },
    changes: { extent: [-30, -20, 30, 20] } })

  for (const [index, [itemId, title]] of [['legend', 'New legend'], ['scale', 'metres']].entries()) {
    await waitFor(() => { expect(getSelect(en.qgisLayoutItem).disabled).toBe(false) })
    set(en.qgisLayoutItem, itemId ?? '')
    set(en.qgisItemTitle, title ?? '')
    apply()
    expectRequest({ action: 'update_layout_item', layoutId: 'sheet', itemId, guard: { ...defaultGuard, projectRevision: 10 + index },
      changes: { title } })
  }
  await waitFor(() => { expect(getSelect(en.qgisLayout).disabled).toBe(false) })
  set(en.qgisLayout, 'inset')
  expectRequest({ action: 'inspect_layout', layoutId: 'inset', guard: { ...defaultGuard, projectRevision: 12 } })
  await waitFor(() => { expect(ui.queryByRole('option', { name: 'Heading' })).toBeNull() })
})

it('switches the project serially, resets layer controls and saves the new dirty revision', async () => {
  const switching = Promise.withResolvers<QgisProjectResult>()
  const { ui, calls, set, getSelect, expectRequest } = setup(async (_id, request) => {
    if (request.action === 'list_projects') return list
    if (request.action === 'status') return { ok: true, kind: 'project', project: first, frame: fromProject(first) }
    if (request.action === 'switch') return switching.promise
    const clean = { ...second, projectRevision: 21 }
    if (request.action === 'save') return { ok: true, kind: 'project', project: clean, frame: fromProject(clean) }
    throw new Error('Unexpected request')
  })
  await ui.findByText('Main map')
  await ui.findByRole('option', { name: second.path })
  expect(ui.getByText(en.qgisModeAFallback)).toBeTruthy()
  set(en.currentLayer, 'alternate')
  set(en.qgisProject, second.path)
  expectRequest({ action: 'switch', projectPath: second.path, guard: { projectId: 'main', leaseGeneration: 1, projectRevision: 7 } })
  set(en.qgisProject, second.path)
  expect(calls.mock.calls.filter(([, request]) => request.action === 'switch')).toHaveLength(1)
  expect(getSelect(en.qgisProject).disabled).toBe(true)
  const dirty = { ...second, dirty: true }
  switching.resolve({ ok: true, kind: 'project', project: dirty, frame: fromProject(dirty) })
  await ui.findByText('Next map')
  expect(ui.queryByText(en.qgisPrintLayouts)).toBeNull()
  expect(getSelect(en.currentLayer).value).toBe('main-layer')
  expect(ui.getByText(en.qgisUnsaved)).toBeTruthy()
  fireEvent.click(ui.getByRole('button', { name: en.qgisSave }))
  expectRequest({ action: 'save', guard: { projectId: 'next', leaseGeneration: 2, projectRevision: 20 } })
  await ui.findByText(en.qgisSaved)
  expect(ui.getByText(en.qgisRevision + ' 21')).toBeTruthy()
})

it.each([false, true])('handles a crashed draft with digest mismatch %s', async (mismatch) => {
  const project: QgisProject = { ...first, draftRecovery: {
    ...draftGuard, available: true, stale: false, updatedAt: '2026-10-10T11:30:00Z', operationCount: 3, summary: 'Draft available',
    projectDigest: mismatch ? 'b'.repeat(64) : first.sha256,
  } }
  const { ui, expectRequest } = setup(async (_id, request) => {
    if (request.action === 'list_projects') return list
    if (request.action === 'status') return { ok: true, kind: 'project', project, frame: null }
    const changed: QgisProject = { ...first, dirty: request.action === 'recover_draft', projectRevision: 8 }
    return { ok: true, kind: 'project', project: changed, frame: fromProject(changed) }
  })
  const banner = await ui.findByRole('region', { name: en.qgisDraftTitle })
  expect(banner.textContent).toContain(en.qgisRevision + ' 5')
  expect(banner.textContent).toContain(en.qgisDraftOperations + ' 3')
  expect(banner.querySelector('time')?.getAttribute('datetime')).toBe('2026-10-10T11:30:00Z')
  const action = mismatch ? 'discard_draft' : 'recover_draft'
  if (mismatch) {
    expect(banner.textContent).toContain(en.qgisDraftStale)
    expect(ui.queryByRole('button', { name: en.qgisRecoverDraft })).toBeNull()
  } else {
    expect(ui.getByRole('button', { name: en.qgisDiscardDraft })).toBeTruthy()
  }
  fireEvent.click(ui.getByRole('button', { name: mismatch ? en.qgisDiscardDraft : en.qgisRecoverDraft }))
  expectRequest({ action, guard: { projectId: 'main', leaseGeneration: 1, projectRevision: 7 },
    draft: { ...draftGuard, projectDigest: mismatch ? 'b'.repeat(64) : first.sha256 } })
  await ui.findByTitle(en.map)
  expect(ui.queryByRole('region', { name: en.qgisDraftTitle })).toBeNull()
  expect(ui.getByText(mismatch ? en.qgisSaved : en.qgisUnsaved)).toBeTruthy()
})

it('shows project layers before a map frame exists and renders a supplied project extent', async () => {
  const { ui, set, getSelect, expectRequest } = setup(async (_id, request) => {
    if (request.action === 'list_projects') return list
    if (request.action === 'status') return { ok: true, kind: 'project', project: second, frame: null }
    if (request.action === 'render_map') return { ok: true, kind: 'project', project: second, frame: fromProject(second) }
    throw new Error('Unexpected request')
  })
  await ui.findByText('Next map')
  expect(getSelect(en.currentLayer).value).toBe('main-layer')
  expect(ui.queryByTitle(en.map)).toBeNull()
  fireEvent.click(ui.getByText(en.qgisMapView))
  set(en.qgisWest, '10')
  set(en.qgisSouth, '20')
  set(en.qgisEast, '50')
  set(en.qgisNorth, '40')
  fireEvent.click(ui.getByRole('button', { name: en.qgisRenderMap }))
  expectRequest({ action: 'render_map', guard: { projectId: 'next', leaseGeneration: 2, projectRevision: 20 }, extent: [10, 20, 50, 40] })
  await ui.findByTitle(en.map)
})
