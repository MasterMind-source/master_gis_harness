// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  compileGisWorkflowV2, computeApprovalDigests, computeDirtyNodes, WorkflowValidationError, type GisWorkflowV2,
} from '../../../gis/agent-planning/src/workflow-v2.ts'
import { Graph } from '../src/client/tabs/workflow/canvas/Graph.tsx'
import { createCanvasStore } from '../src/client/tabs/workflow/canvas/store.ts'
import { WorkflowCanvas } from '../src/client/tabs/workflow/canvas/WorkflowCanvas.tsx'
import { en, zh } from '../src/client/tabs/workflow/locales.ts'
import type {} from '../src/client/tabs/workflow/register.ts'
import type {
  WorkflowCanvasPorts, WorkflowFailure, WorkflowId, WorkflowNodeId, WorkflowPanelController, WorkflowRemoteReply,
  WorkflowRunId, WorkflowRunSnapshotView,
} from '../src/client/workflow-types.ts'

// These graphs have no extensions. Keep the Node-only release key loader out of jsdom.
vi.mock('../../../gis/sandbox-runner/src/index.ts', async () => ({ trustDomain: (await import('zod')).z.never() }))
vi.mock('../../../gis/sandbox-runner/hardware/index.mjs', () => ({
  hardwareFacts() { throw new Error('Canvas graphs cannot probe Host hardware') },
}))

const workflow: GisWorkflowV2 = {
  schemaVersion: 'gis-workflow.v2', workflowId: 'survey', name: 'Survey', revision: 1, assetSnapshotDigest: 'none',
  budget: { maxWallClockSec: 20, maxCpuThreads: 1, maxRamMiB: 128, allowGpu: false, maxNodes: 6, maxFanOutItems: 2 },
  nodes: [
    { nodeId: 'source', kind: 'input', params: { dataType: 'vector', path: 'grid.gpkg' },
      declaredCrs: 'EPSG:26918', declaredUnit: 'meter', ui: { x: 40, y: 60 } },
    { nodeId: 'sink', kind: 'output', params: { dataType: 'vector' }, ui: { x: 350, y: 60 } },
  ],
  edges: [{ edgeId: 'link', fromNodeId: 'source', fromPort: 'output', toNodeId: 'sink', toPort: 'input' }],
}
const port = { dataType: 'vector', crs: 'EPSG:26918', unit: 'meter' }
const ports: WorkflowCanvasPorts[] = [
  { nodeId: 'source', inputs: [], outputs: [{ ...port, name: 'output' }] },
  { nodeId: 'sink', inputs: [{ ...port, name: 'input' }], outputs: [] },
]
const t = makeTranslate(en)

function fixture(graph = workflow): WorkflowRunSnapshotView {
  return {
    ...computeApprovalDigests(graph), workflow: graph, ports, runId: brandString<WorkflowRunId>('run-1'),
    workflowId: brandString<WorkflowId>(graph.workflowId), name: graph.name, revision: graph.revision,
    leaseGeneration: 0, state: 'approved', artifacts: [], samples: [],
    nodes: graph.nodes.map(({ nodeId, kind }) => ({ nodeId: brandString<WorkflowNodeId>(nodeId), kind, toolName: kind,
      attempt: 1, verified: true, dirty: false, state: 'completed' })),
  }
}

function ok<V>(value: V): WorkflowRemoteReply<V> {
  return { ok: true, value: { ok: true, value } }
}

beforeEach(() => {
  vi.stubGlobal('PointerEvent', class extends MouseEvent {
    readonly pointerId = 1
    readonly isPrimary = true
  })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('pans, zooms, and drags a DOM node without changing any approval digest or dirty flag', () => {
  const run = fixture()
  const store = createCanvasStore(run, workflow)
  const view = render(<Graph store={store} t={t} editable onConnect={vi.fn()} />)
  const canvas = view.getByLabelText('Workflow canvas')
  const button = view.getByRole('button', { name: /source · input/ })
  const wire = view.container.querySelector('[data-edge-id="link"]')
  const before = wire?.getAttribute('d')
  fireEvent.pointerDown(button, { clientX: 50, clientY: 65, button: 0 })
  fireEvent.pointerMove(canvas, { clientX: 80, clientY: 100 })
  fireEvent.pointerUp(canvas, { clientX: 80, clientY: 100 })
  expect(store.getSnapshot().workflow.nodes[0]?.ui).toEqual({ x: 70, y: 95 })
  expect(compileGisWorkflowV2(store.getSnapshot().workflow).approvalDigests).toEqual(computeApprovalDigests(workflow))
  expect(store.getSnapshot().dirty.get('source')).toBe(false)
  expect(before).toMatch(/^M .* C /u)
  expect(wire?.getAttribute('d')).not.toBe(before)
  fireEvent.pointerDown(canvas, { clientX: 1, clientY: 1, button: 0 })
  fireEvent.pointerMove(canvas, { clientX: 20, clientY: 30 })
  fireEvent.pointerUp(canvas)
  expect(store.getSnapshot().viewport.panX).toBe(19)
  fireEvent.wheel(canvas, { deltaY: -100, clientX: 10, clientY: 10 })
  expect(store.getSnapshot().viewport.zoom).toBeGreaterThan(1)
  fireEvent.click(view.getByRole('button', { name: 'Fit view' }))
  expect(Number.isFinite(store.getSnapshot().viewport.zoom)).toBe(true)
  fireEvent.click(view.getByRole('button', { name: 'Reset zoom' }))
  expect(store.getSnapshot().viewport).toEqual({ panX: 0, panY: 0, zoom: 1 })
})

it('previews and deletes wires, shows Host CRS and unit failures, and saves a validated rev+1 parameter edit', async () => {
  const graph: GisWorkflowV2 = { ...workflow, nodes: [
    ...workflow.nodes,
    { nodeId: 'mismatch', kind: 'output', params: { dataType: 'vector' }, declaredCrs: 'EPSG:4326', declaredUnit: 'degree' },
    { nodeId: 'units', kind: 'output', params: { dataType: 'vector' }, declaredCrs: 'EPSG:26918', declaredUnit: 'pixel' },
  ], edges: [
    ...workflow.edges,
    { edgeId: 'geographic', fromNodeId: 'degrees', fromPort: 'output', toNodeId: 'mismatch', toPort: 'input' },
    { edgeId: 'pixels', fromNodeId: 'pixels', fromPort: 'output', toNodeId: 'units', toPort: 'input' },
  ] }
  graph.nodes.push(
    { nodeId: 'degrees', kind: 'input', params: { dataType: 'vector', path: 'degree.gpkg' }, declaredCrs: 'EPSG:4326', declaredUnit: 'degree' },
    { nodeId: 'pixels', kind: 'input', params: { dataType: 'vector', path: 'pixel.gpkg' }, declaredCrs: 'EPSG:26918', declaredUnit: 'pixel' },
  )
  const run = { ...fixture(graph), ports: [
    ...ports,
    ...['mismatch', 'units'].map(nodeId => ({ nodeId, inputs: [{ ...port, name: 'input' }], outputs: [] })),
    ...['degrees', 'pixels'].map(nodeId => ({ nodeId, inputs: [], outputs: [{ ...port, name: 'output' }] })),
  ] }
  const validate = vi.fn<NonNullable<WorkflowPanelController['validateDraft']>>(async (_run, candidate) => {
    try {
      const next = compileGisWorkflowV2(candidate)
      return ok({ ...next.approvalDigests, revision: next.workflow.revision,
        dirtyNodes: computeDirtyNodes(graph, next), ports: run.ports })
    } catch (error) {
      if (!(error instanceof WorkflowValidationError)) throw error
      return { ok: true, value: { ok: false, code: error.code, diagnostic: error.diagnostic } }
    }
  })
  const save = vi.fn<NonNullable<WorkflowPanelController['saveDraft']>>(async (_run, next) => ok(next.revision))
  const execute = vi.fn()
  const view = render(<WorkflowCanvas run={run} workflow={graph} t={t} disabled={false} validateDraft={validate}
    saveDraft={save} refresh={vi.fn()} execute={execute} renderApproval={() => null} renderEvidence={() => null} />)
  const canvas = view.getByLabelText('Workflow canvas')
  const click = (name: string) => fireEvent.click(view.getByRole('button', { name }))
  click('Run')
  expect(execute).toHaveBeenCalledWith({ kind: 'run' })
  fireEvent.click(view.getByRole('button', { name: /source · input/ }))
  click('Run selected node')
  expect(execute).toHaveBeenCalledWith({ kind: 'node', nodeId: 'source' })

  fireEvent.pointerDown(view.container.querySelector('[data-edge-id="link"]') as SVGPathElement)
  click('Delete wire')
  await waitFor(() => { expect(view.getByRole('alert').textContent).toContain('MISSING_REQUIRED_INPUT') })
  const output = view.getByRole('button', { name: 'Output output on source' })
  expect(output.textContent).toContain('EPSG:26918 · meter')
  fireEvent.pointerDown(output, { clientX: 278, clientY: 125, button: 0 })
  fireEvent.pointerMove(canvas, { clientX: 350, clientY: 125 })
  expect(view.container.querySelector('svg path:last-child')?.getAttribute('d')).toMatch(/^M .* C /u)
  fireEvent.pointerUp(view.getByRole('button', { name: 'Input input on sink' }))
  await waitFor(() => { expect(view.queryByRole('alert')).toBeNull() })
  expect(view.container.querySelector('[data-edge-id^="edge-"]')?.getAttribute('d')).toMatch(/^M .* C /u)

  for (const [edge, node, error] of [['geographic', 'mismatch', 'CRS_MISMATCH'], ['pixels', 'units', 'UNIT_MISMATCH']]) {
    fireEvent.pointerDown(view.container.querySelector(`[data-edge-id="${edge}"]`) as SVGPathElement)
    click('Delete wire')
    await waitFor(() => { expect(view.getByRole('alert').textContent).toContain('MISSING_REQUIRED_INPUT') })
    fireEvent.pointerDown(output, { button: 0 })
    fireEvent.pointerUp(view.getByRole('button', { name: `Input input on ${node}` }))
    await waitFor(() => { expect(view.getByRole('alert').textContent).toContain(error) })
    expect(view.container.querySelector('[data-invalid="true"]')).not.toBeNull()
    click('Discard draft')
  }

  fireEvent.click(view.getByRole('button', { name: /source · input/ }))
  fireEvent.change(view.getByRole('textbox', { name: 'Node parameters (JSON)' }),
    { target: { value: '{"dataType":"vector","path":"next.gpkg"}' } })
  click('Apply parameters')
  await waitFor(() => { expect((view.getByRole('button', { name: 'Save revision' }) as HTMLButtonElement).disabled).toBe(false) })
  expect(view.getByText(/all four digests · Rev #2/u).textContent).toContain('Rev #2')
  expect(view.getByText('Parameter digest')).toBeTruthy()
  click('Save revision')
  await waitFor(() => { expect(save).toHaveBeenCalledWith(run, expect.objectContaining({ revision: 2 })) })
})

function parameterCanvas() {
  const graph: GisWorkflowV2 = {
    ...workflow, nodes: [...workflow.nodes, { nodeId: 'buffer', kind: 'tool', toolName: 'vector.buffer',
      params: { output: 'buffer.gpkg', distance_m: 20, cap: 'flat', fixed: false, custom: { keep: true } } }],
    edges: [...workflow.edges, { edgeId: 'buffer-in', fromNodeId: 'source', fromPort: 'output',
      toNodeId: 'buffer', toPort: 'input' }],
  }
  const editable = { wired: false, frozen: false, required: false }
  const run: WorkflowRunSnapshotView = { ...fixture(graph), leaseGeneration: 3, ports: [
    ...ports,
    { nodeId: 'buffer', inputs: [{ ...port, name: 'input' }], outputs: [], parameterFields: [
      { ...editable, name: 'output', type: 'string', required: true },
      { ...editable, name: 'distance_m', type: 'number', required: true, description: 'Distance in meters' },
      { ...editable, name: 'segments', type: 'integer', default: 8 },
      { ...editable, name: 'dissolve', type: 'boolean', default: false },
      { ...editable, name: 'cap', type: 'string', enum: ['flat', 'round'] },
      { ...editable, name: 'input', type: 'string', wired: true },
      { ...editable, name: 'fixed', type: 'boolean', const: false, frozen: true },
      { ...editable, name: 'custom', type: 'object' },
    ] },
  ] }
  const validate = vi.fn<NonNullable<WorkflowPanelController['validateDraft']>>(async (_run, next) =>
    ok({ ...compileGisWorkflowV2(next).approvalDigests, revision: next.revision, dirtyNodes: [], ports: run.ports ?? [] }))
  const save = vi.fn<NonNullable<WorkflowPanelController['saveDraft']>>(async (_run, next) => ok(next.revision))
  const props = { workflow: graph, t, disabled: false, validateDraft: validate, saveDraft: save, refresh: vi.fn(),
    execute: vi.fn(), renderApproval: () => null, renderEvidence: () => null }
  const view = render(<WorkflowCanvas {...props} run={run} />)
  const select = () => fireEvent.click(view.getByRole('button', { name: /buffer · vector.buffer/u }))
  select()
  return { graph, run, validate, save, props, view, select }
}

it('edits declared scalar parameters, keeps omitted defaults and reviews all four digests before saving', async () => {
  const { graph, run, validate, save, view } = parameterCanvas()
  const output = view.getByRole('textbox', { name: 'output' })
  expect(output).toHaveProperty('required', true)
  const form = output.closest('form')
  if (!form) throw new Error('Expected a parameter form')
  expect(view.getByText('Distance in meters')).toBeTruthy()
  expect(view.getByRole('spinbutton', { name: 'segments' })).toHaveProperty('placeholder', '8')
  expect(view.getByRole('textbox', { name: 'input' })).toHaveProperty('disabled', true)
  expect(view.getByRole('combobox', { name: 'fixed' })).toHaveProperty('disabled', true)
  fireEvent.change(output, { target: { value: 'next.gpkg' } })
  fireEvent.change(view.getByRole('spinbutton', { name: 'distance_m' }), { target: { value: '12.5' } })
  fireEvent.change(view.getByRole('combobox', { name: 'dissolve' }), { target: { value: 'false' } })
  fireEvent.change(view.getByRole('combobox', { name: 'cap' }), { target: { value: '"round"' } })
  fireEvent.click(within(form).getByRole('button', { name: 'Apply parameters' }))
  const [observed, candidate] = validate.mock.calls[0] ?? []
  if (!candidate) throw new Error('Expected a validated draft')
  expect(observed).toBe(run)
  expect(candidate.revision).toBe(2)
  expect(candidate.edges).toEqual(graph.edges)
  expect(candidate.nodes.find(node => node.nodeId === 'buffer')?.params).toEqual({
    output: 'next.gpkg', distance_m: 12.5, dissolve: false, cap: 'round', fixed: false, custom: { keep: true },
  })
  const gate = within(await view.findByRole('region', { name: en.revisionGate }))
  const digests = compileGisWorkflowV2(candidate).approvalDigests
  expect(digests.paramsDigest).not.toBe(run.paramsDigest)
  for (const [key, digest] of Object.entries(digests)) {
    const label = en[key as keyof typeof digests]
    expect(gate.getByText(label).nextElementSibling?.textContent).toBe(digest)
  }
  const saveButton = gate.getByRole<HTMLButtonElement>('button', { name: 'Save revision' })
  await waitFor(() => { expect(saveButton).toHaveProperty('disabled', false) })
  fireEvent.click(saveButton)
  await waitFor(() => { expect(save).toHaveBeenCalledExactlyOnceWith(run, candidate) })
})

it('rejects invalid JSON and wired or frozen edits, and fences an accepted JSON edit by the observed lease', async () => {
  const { graph, run, validate, save, props, view } = parameterCanvas()
  const raw = view.getByLabelText('Node parameters (JSON)')
  const form = raw.closest('form')
  if (!form) throw new Error('Expected a raw parameter form')
  const details = form.closest('details')
  if (!details) throw new Error('Expected a collapsible JSON editor')
  details.open = true
  const apply = within(form).getByRole('button', { name: 'Apply parameters' })
  const current = graph.nodes.find(node => node.nodeId === 'buffer')?.params
  for (const value of ['[', '[]', JSON.stringify({ ...current, input: 'wired.gpkg' }), JSON.stringify({ ...current, fixed: true }),
    JSON.stringify({ ...current, fixed: undefined })]) {
    fireEvent.change(raw, { target: { value } })
    fireEvent.click(apply)
    expect(within(form).getByRole('alert')).toBeTruthy()
    expect(validate).not.toHaveBeenCalled()
  }
  const next = { ...current, custom: { keep: false } }
  fireEvent.change(raw, { target: { value: JSON.stringify(next) } })
  fireEvent.click(apply)
  const saveButton = view.getByRole('button', { name: 'Save revision' })
  await waitFor(() => { expect(saveButton).toHaveProperty('disabled', false) })
  expect(validate).toHaveBeenCalledExactlyOnceWith(run, expect.objectContaining({ revision: 2 }))
  expect(validate.mock.calls[0]?.[1].nodes).toContainEqual(expect.objectContaining({ nodeId: 'buffer', params: next }))
  view.rerender(<WorkflowCanvas {...props} run={{ ...run, leaseGeneration: run.leaseGeneration + 1 }} />)
  expect(view.getByRole('alert').textContent).toContain(en.STALE_REVISION_OR_LEASE)
  expect(saveButton).toHaveProperty('disabled', true)
  expect(view.getByRole('textbox', { name: 'output' })).toHaveProperty('disabled', true)
  fireEvent.click(saveButton)
  expect(save).not.toHaveBeenCalled()
})

it('applies wire locks from the draft before Host validation and releases them when the wire is deleted', () => {
  const store = createCanvasStore(fixture(), workflow)
  const wire = workflow.edges[0]
  if (!wire) throw new Error('Expected a wire fixture')
  const params = { dataType: 'vector', input: 'next.gpkg' }
  store.removeEdge(wire.edgeId)
  store.connect(wire)
  expect(store.editNode('sink', params)).toBe(false)
  expect(store.getSnapshot().workflow.edges).toEqual([wire])
  store.removeEdge(wire.edgeId)
  expect(store.editNode('sink', params)).toBe(true)
  expect(store.getSnapshot().workflow.nodes.find(node => node.nodeId === 'sink')?.params).toEqual(params)
})

const csvParams = {
  dataType: 'vector[]', batch: {
    keyFields: ['site'],
    sources: {
      parcels: { columns: { site: 'string', file: 'path', note: 'string' }, inputs: { geometry: 'file' },
        csv: '\uFEFFfile,site,note\r\none.gpkg,北区,"one, ""quoted""\r\nline"\r\ntwo.gpkg,北区,=2+2\r\n' },
      projected: { columns: { key: 'string', file: 'path' }, inputs: { inspect: 'file' },
        rows: [{ key: 'south', file: 'south.gpkg' }] },
    },
    content: [{ path: 'one.gpkg', kind: 'file', sizeBytes: 99, sha256: 'x'.repeat(64) }],
  },
}

function csvGraph(): GisWorkflowV2 {
  return { ...workflow, nodes: [{ nodeId: 'source', kind: 'input', params: csvParams }], edges: [] }
}

function csvFixture(graph: GisWorkflowV2) {
  return { ...fixture(), workflow: graph }
}

it.each([
  { translate: t, heading: 'CSV draft manifest', preview: /Unverified local preview/u, type: 'Type path',
    slot: 'Input slot geometry', key: 'Sample key', formula: 'Formula-like text', source: 'Node source · Source parcels',
    projected: 'Node source · Source projected' },
  { translate: makeTranslate(zh), heading: 'CSV 草稿清单', preview: /未核验的本地预览/u, type: '类型 path',
    slot: '输入槽位 geometry', key: '样本键', formula: '公式样式 · 仅显示文本', source: '节点 source · 来源 parcels',
    projected: '节点 source · 来源 projected' },
])('renders inline CSV and projected records with localized mapping and unverified labels ($heading)', (copy) => {
  const graph = csvGraph()
  const view = render(<WorkflowCanvas run={csvFixture(graph)} workflow={graph} t={copy.translate} disabled={false}
    validateDraft={undefined} saveDraft={undefined} refresh={vi.fn()} execute={vi.fn()}
    renderApproval={() => null} renderEvidence={() => null} />)
  const preview = within(view.getByRole('region', { name: copy.heading }))
  const table = within(preview.getByRole('table', { name: copy.source }))
  expect(preview.getByText(copy.preview)).toBeTruthy()
  expect(table.getByRole('columnheader', { name: new RegExp(`^file\\s*${copy.type}\\s*${copy.slot}$`, 'u') })).toBeTruthy()
  expect(table.getByRole('columnheader', { name: new RegExp(`site.*${copy.key}`, 'u') })).toBeTruthy()
  expect(table.getByRole('row', { name: /2 one.gpkg 北区 one, "quoted" line/u })).toBeTruthy()
  const formula = table.getByRole('cell', { name: /^=2\+2/u })
  expect(within(formula).getByText(copy.formula)).toBeTruthy()
  expect(formula.getAttribute('data-formula')).toBe('true')
  expect(formula.closest('tr')?.getAttribute('data-formula')).toBe('true')
  expect(table.getByRole('columnheader', { name: new RegExp(`note.*${copy.formula}`, 'u') }).getAttribute('data-formula')).toBe('true')
  expect(within(preview.getByRole('table', { name: copy.projected })).getByRole('cell', { name: 'south.gpkg' })).toBeTruthy()
  expect(preview.queryByRole('status')).toBeNull()
  expect(preview.queryByText(csvParams.batch.content[0]?.sha256 ?? '')).toBeNull()
})

it('changes the CSV row limit without hiding formula warnings or editing the draft', () => {
  const { parcels } = csvParams.batch.sources
  const params = { ...csvParams, batch: { ...csvParams.batch, sources: {
    parcels: { ...parcels, csv: parcels.csv + 'three.gpkg,south,regular\r\n' },
  } } }
  const graph: GisWorkflowV2 = { ...csvGraph(), nodes: [{ nodeId: 'source', kind: 'input', params }] }
  const view = render(<WorkflowCanvas run={csvFixture(graph)} workflow={graph} t={t} disabled={false}
    validateDraft={undefined} saveDraft={undefined} refresh={vi.fn()} execute={vi.fn()}
    renderApproval={() => null} renderEvidence={() => null} />)
  const limit = view.getByRole('combobox', { name: 'CSV preview rows' })
  expect(limit).toHaveProperty('value', '8')
  expect(Array.from(limit.querySelectorAll('option'), option => Number(option.value))).toEqual(Array.from({ length: 50 }, (_, i) => i + 1))
  fireEvent.change(limit, { target: { value: '1' } })
  expect(view.queryByRole('cell', { name: 'three.gpkg' })).toBeNull()
  expect(view.getByRole('cell', { name: /^=2\+2/u })).toBeTruthy()
  fireEvent.change(limit, { target: { value: '50' } })
  expect(view.getByRole('cell', { name: 'three.gpkg' })).toBeTruthy()
  expect(view.queryByRole('alert')).toBeNull()
})

it('marks both Host conflict rows, reported columns and key columns only in the named draft source', async () => {
  const graph = csvGraph()
  const run = csvFixture(graph)
  const validate = vi.fn<NonNullable<WorkflowPanelController['validateDraft']>>()
  const report = (code: string, diagnostic: NonNullable<WorkflowFailure['diagnostic']>) =>
    ({ ok: true, value: { ok: false, code, diagnostic } } as const)
  validate.mockResolvedValueOnce(report('DUPLICATE_BATCH_KEY', {
    location: { nodeId: 'source', file: 'parcels', row: 4, key: 'keyFields' },
    conflict: { nodeId: 'source', file: 'parcels', row: 2, key: 'keyFields' },
  })).mockResolvedValueOnce(report('INVALID_BATCH_FIELD', {
    location: { nodeId: 'source', file: 'parcels', row: 4, column: 1, field: 'file' },
  })).mockResolvedValueOnce(report('OUTPUT_PATH_CONFLICT', {
    location: { nodeId: 'source', file: 'projected', row: 1 },
    conflict: { nodeId: 'source', file: 'parcels', row: 4 },
  }))
  const view = render(<WorkflowCanvas run={run} workflow={graph} t={t} disabled={false} validateDraft={validate}
    saveDraft={vi.fn()} refresh={vi.fn()} execute={vi.fn()} renderApproval={() => null} renderEvidence={() => null} />)
  const raw = within(view.getByRole('table', { name: 'Node source · Source parcels' }))
  const projected = within(view.getByRole('table', { name: 'Node source · Source projected' }))
  const clickValidate = () => fireEvent.click(view.getByRole('button', { name: 'Validate' }))
  expect(raw.getByRole('row', { name: /^4 /u }).hasAttribute('data-host-issue')).toBe(false)
  clickValidate()
  await waitFor(() => { expect(view.getByRole('alert').textContent).toContain('DUPLICATE_BATCH_KEY') })
  expect(raw.getAllByRole<HTMLTableRowElement>('row').filter(row => row.hasAttribute('data-host-issue')).map(row => row.cells[0]?.textContent))
    .toEqual(['2Host validation issue', '4Host validation issue'])
  expect(raw.getByRole('columnheader', { name: /^site/u }).getAttribute('data-host-issue')).toBe('true')
  expect(projected.getByRole('row', { name: /^1 /u }).hasAttribute('data-host-issue')).toBe(false)
  clickValidate()
  await waitFor(() => { expect(view.getByRole('alert').textContent).toContain('Column 1') })
  expect(raw.getByRole('columnheader', { name: /^file/u }).hasAttribute('data-host-issue')).toBe(true)
  expect(raw.getByRole('cell', { name: 'two.gpkg' }).hasAttribute('data-host-issue')).toBe(true)
  expect(raw.getByRole('cell', { name: 'one.gpkg' }).hasAttribute('data-host-issue')).toBe(false)
  expect(raw.getByRole('columnheader', { name: /^site/u }).hasAttribute('data-host-issue')).toBe(false)
  clickValidate()
  await waitFor(() => { expect(view.getByRole('alert').textContent).toContain('OUTPUT_PATH_CONFLICT') })
  expect(projected.getByRole('cell', { name: 'south.gpkg' }).closest('tr')?.hasAttribute('data-host-issue')).toBe(true)
  expect(raw.getByRole('cell', { name: 'two.gpkg' }).closest('tr')?.hasAttribute('data-host-issue')).toBe(true)
})

it('requires Host draft validation and reports a fresh Host refusal on save', async () => {
  const graph = csvGraph()
  const run = csvFixture(graph)
  const validate = vi.fn<NonNullable<WorkflowPanelController['validateDraft']>>(async () =>
    ok({ ...computeApprovalDigests(workflow), revision: 2, paramsDigest: 'validated-metadata', dirtyNodes: [], ports: [] }))
  const save = vi.fn<NonNullable<WorkflowPanelController['saveDraft']>>(async () => ({ ok: true, value: { ok: false,
    code: 'INVALID_BATCH_FIELD', diagnostic: { location: { field: 'params.batch.content' } } } }))
  const view = render(<WorkflowCanvas run={run} workflow={graph} t={makeTranslate(zh)} disabled={false}
    validateDraft={validate} saveDraft={save} refresh={vi.fn()} execute={vi.fn()}
    renderApproval={() => null} renderEvidence={() => null} />)
  fireEvent.click(view.getByRole('button', { name: /source · input/u }))
  const params = { ...csvParams, batch: { ...csvParams.batch, keyFields: ['site', 'note'] } }
  fireEvent.change(view.getByRole('textbox', { name: '节点参数（JSON）' }), { target: { value: JSON.stringify(params) } })
  fireEvent.click(view.getByRole('button', { name: '应用参数' }))
  const button = view.getByRole('button', { name: '保存修订' })
  if (!(button instanceof HTMLButtonElement)) throw new Error('Expected a save button')
  expect(button.disabled).toBe(true)
  await waitFor(() => { expect(button.disabled).toBe(false) })
  const preview = within(view.getByRole('region', { name: 'CSV 草稿清单' }))
  expect(preview.getByRole('status').textContent).toBe('宿主已校验草稿结构')
  expect(preview.getByText(/未核验的本地预览/u)).toBeTruthy()
  fireEvent.click(button)
  await waitFor(() => { expect(view.getByRole('alert').textContent).toContain('宿主校验提示') })
  expect(save).toHaveBeenCalledExactlyOnceWith(run, expect.objectContaining({ revision: 2 }))
  expect(save.mock.calls[0]?.[1]).toEqual(validate.mock.calls[0]?.[1])
  expect(button.disabled).toBe(true)
  expect(preview.queryByRole('status')).toBeNull()
})
