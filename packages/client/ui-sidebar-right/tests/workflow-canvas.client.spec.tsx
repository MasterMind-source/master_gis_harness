// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  compileGisWorkflowV2, computeApprovalDigests, computeDirtyNodes, WorkflowValidationError, type GisWorkflowV2,
} from '../../../gis/agent-planning/src/workflow-v2.ts'
import { Graph } from '../src/client/tabs/workflow/canvas/Graph.tsx'
import { createCanvasStore } from '../src/client/tabs/workflow/canvas/store.ts'
import { WorkflowCanvas } from '../src/client/tabs/workflow/canvas/WorkflowCanvas.tsx'
import { en } from '../src/client/tabs/workflow/locales.ts'
import type {} from '../src/client/tabs/workflow/register.ts'
import type {
  WorkflowCanvasPorts, WorkflowId, WorkflowNodeId, WorkflowPanelController, WorkflowRemoteReply, WorkflowRunId, WorkflowRunSnapshotView,
} from '../src/client/workflow-types.ts'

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
