/** Local Workflow draft, pointer interaction and view state over the shared Zustand engine. */
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { GisWorkflowV2, WorkflowEdgeV2 } from '@deepseek-ai/dsh-gis-agent-planning/workflow-types'
import type { WorkflowDraft, WorkflowDraftNode } from '@deepseek-ai/dsh-schedule/workflow-types'
import type {
  WorkflowCanvasPorts, WorkflowDraftPreview, WorkflowFailure, WorkflowRunSnapshotView,
} from '../../../workflow-types.ts'

/** A point in the canvas or viewport coordinate system. */
export interface Point { x: number; y: number }

/** A wire endpoint identified by node and declared port name. */
export interface PortAddress { nodeId: string; port: string }

type Gesture = { pointerId: number; start: Point; origin: Point }
/** Canvas document and live editor state. The committed run supplies approval digests. */
export interface CanvasState {
  workflow: WorkflowDraft
  run: WorkflowRunSnapshotView
  viewport: { panX: number; panY: number; zoom: number }
  selectedNodeId: string | null
  selectedEdgeId: string | null
  draggingNode: (Gesture & { nodeId: string }) | null
  panning: Gesture | null
  connectingPort: (PortAddress & { pointerId: number; cursor: Point }) | null
  ports: readonly WorkflowCanvasPorts[]
  dirty: ReadonlyMap<string, boolean>
  diagnostic: WorkflowFailure | null
  preview: WorkflowDraftPreview | null
  draftBase: WorkflowRunSnapshotView | null
  savedRevision: number | null
  editVersion: number
}

interface CanvasStore extends Pick<SnapshotStore<CanvasState>, 'set'> {
  readonly getSnapshot: () => CanvasState
  readonly subscribe: (listener: () => void) => () => void
  update(patch: Partial<CanvasState>): void
  sync(run: WorkflowRunSnapshotView): void
  readonly discard: () => void
  moveNode(nodeId: string, ui: Point): void
  editNode(nodeId: string, params: WorkflowDraftNode['params']): boolean
  connect(edge: WorkflowEdgeV2): void
  removeEdge(edgeId: string): void
}

/** Width reserved by one DOM node in the graph coordinate system. */
export const nodeWidth = 236
/** Height of a draggable node's header and status row. */
export const nodeHeader = 50
/** Height allocated to each port row. */
export const portHeight = 30

function position(node: WorkflowDraftNode, index: number): Point {
  return node.ui ?? { x: 24 + (index % 3) * 280, y: 24 + Math.floor(index / 3) * 286 }
}

function documentFor(workflow: GisWorkflowV2, previous?: WorkflowDraft) {
  const positions = new Map(previous?.nodes.map(node => [node.nodeId, node.ui]))
  return { ...workflow, nodes: workflow.nodes.map((node, index) =>
    ({ ...node, ui: positions.get(node.nodeId) ?? position(node, index) })) }
}

function dirtyFrom(run: WorkflowRunSnapshotView) {
  return new Map(run.nodes.map(node => [node.nodeId, node.dirty]))
}

/**
 * Resolve view locks for both editors against the currently displayed draft.
 * @param state - Canvas document and last Host projection.
 * @param node - Node being edited.
 * @returns Parameter names whose presence and values must be preserved.
 */
export function lockedParameterNames(state: CanvasState, node: WorkflowDraftNode): ReadonlySet<string> {
  const names = new Set(state.workflow.edges.filter(edge => edge.toNodeId === node.nodeId).map(edge => edge.toPort))
  const binding = node.kind === 'tool' ? node.extensionBinding : undefined
  if (binding) {
    names.add('snapshot_id')
    names.add('expected_manifest_sha256')
    names.add(binding.kind === 'codec' ? 'codec_extension_id' : 'extension_id')
    if (binding.kind === 'operator' && names.has('input')) names.add('inputs')
    if (binding.kind === 'qgis_script' || binding.kind === 'qgis_model') names.add('algorithmId')
  }
  const fields = state.ports.find(ports => ports.nodeId === node.nodeId)?.parameterFields ?? []
  for (const field of fields) {
    if (field.frozen || (field.wired && (state.draftBase === null || state.preview !== null))) names.add(field.name)
  }
  return names
}

/**
 * Route a wire between two graph coordinates.
 * @param from - Output anchor in graph units.
 * @param to - Input anchor or pointer in graph units.
 * @returns Horizontal cubic Bezier path for a workflow wire.
 */
export function wirePath(from: Point, to: Point): string {
  const control = Math.max(40, Math.abs(to.x - from.x) * 0.5)
  return `M ${from.x} ${from.y} C ${from.x + control} ${from.y}, ${to.x - control} ${to.y}, ${to.x} ${to.y}`
}

/**
 * Keep draft edits separate from incoming run snapshots until save or discard.
 * @param run - First live snapshot for this mounted canvas.
 * @param workflow - Authored graph from the snapshot.
 * @returns Observable editor state with immutable edits.
 */
export function createCanvasStore(run: WorkflowRunSnapshotView, workflow: GisWorkflowV2): CanvasStore {
  const store = createSnapshotStore<CanvasState>({
    run, workflow: documentFor(workflow), viewport: { panX: 0, panY: 0, zoom: 1 },
    selectedNodeId: null, selectedEdgeId: null, panning: null, draggingNode: null, connectingPort: null,
    ports: run.ports ?? [], dirty: dirtyFrom(run), diagnostic: null, preview: null,
    draftBase: null, savedRevision: null, editVersion: 0,
  })
  const update = (patch: Partial<CanvasState>) => { store.set({ ...store.getSnapshot(), ...patch }) }

  function change(workflow: WorkflowDraft) {
    const { run, draftBase, editVersion } = store.getSnapshot()
    const base = draftBase ?? run
    update({ workflow: { ...workflow, revision: base.revision + 1 }, draftBase: base, diagnostic: null, preview: null,
      editVersion: editVersion + 1 })
  }

  function reset(run: WorkflowRunSnapshotView) {
    const { workflow, editVersion, selectedEdgeId } = store.getSnapshot()
    const next = run.workflow ? documentFor(run.workflow, workflow) : workflow
    update({ run, workflow: next, dirty: dirtyFrom(run), ports: run.ports ?? [], diagnostic: null,
      selectedEdgeId: next.edges.some(edge => edge.edgeId === selectedEdgeId) ? selectedEdgeId : null,
      draftBase: null, preview: null, savedRevision: null, editVersion: editVersion + 1 })
  }

  return {
    ...store, update,
    subscribe: listener => store.subscribe(listener),
    getSnapshot: () => store.getSnapshot(),
    sync(run: WorkflowRunSnapshotView) {
      const state = store.getSnapshot()
      if (run === state.run) return
      if (state.draftBase) {
        if (state.savedRevision !== null && run.revision >= state.savedRevision) reset(run)
        else update({ run })
      } else if (run.revision !== state.run.revision) reset(run)
      else update({ run, dirty: dirtyFrom(run), ports: run.ports ?? [] })
    },
    discard: () => { reset(store.getSnapshot().run) },
    moveNode(nodeId: string, ui: Point) {
      const { workflow } = store.getSnapshot()
      update({ workflow: { ...workflow, nodes: workflow.nodes.map(node => node.nodeId === nodeId ? { ...node, ui } : node) } })
    },
    editNode(nodeId: string, params: WorkflowDraftNode['params']) {
      const state = store.getSnapshot()
      const { workflow } = state
      const node = workflow.nodes.find(candidate => candidate.nodeId === nodeId)
      if (!node) return false
      for (const name of lockedParameterNames(state, node)) {
        if (Object.hasOwn(params, name) !== Object.hasOwn(node.params, name) ||
          JSON.stringify(params[name]) !== JSON.stringify(node.params[name])) return false
      }
      change({ ...workflow, nodes: workflow.nodes.map(node => node.nodeId === nodeId ? { ...node, params } : node) })
      return true
    },
    connect(edge: WorkflowEdgeV2) {
      const { workflow } = store.getSnapshot()
      change({ ...workflow, edges: [...workflow.edges, edge] })
      update({ selectedEdgeId: edge.edgeId, selectedNodeId: null })
    },
    removeEdge(edgeId: string) {
      const { workflow } = store.getSnapshot()
      change({ ...workflow, edges: workflow.edges.filter(edge => edge.edgeId !== edgeId) })
      update({ selectedEdgeId: null })
    },
  }
}
