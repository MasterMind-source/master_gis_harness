/** DOM nodes and pointer gestures over an SVG wire plane. */
import { useEffect, useRef, useSyncExternalStore, type PointerEvent, type ReactNode } from 'react'
import type { GisWorkflowV2 } from '@deepseek-ai/dsh-gis-agent-planning/workflow-types'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { WorkflowCanvasPort } from '../../../workflow-types.ts'
import { nodeHeader, nodeWidth, portHeight, wirePath, type createCanvasStore, type Point, type PortAddress } from './store.ts'
import css from './WorkflowCanvas.module.css'

type Store = ReturnType<typeof createCanvasStore>
type Translate = TranslateNS<'sidebarRightWorkflow'>
type Node = GisWorkflowV2['nodes'][number]

const clampZoom = (value: number) => Math.max(0.15, Math.min(2.5, value))

function targetPort(target: EventTarget | null): PortAddress | undefined {
  if (!(target instanceof Element)) return
  const { nodeId, input } = target.closest<HTMLElement>('[data-input]')?.dataset ?? {}
  if (nodeId !== undefined && input !== undefined) return { nodeId, port: input }
}

/** @param props - Canvas snapshot engine, edit actions and localized labels.
 * @returns The interactive graph viewport and view controls.
 */
export function Graph({ store, t, editable, onConnect }: {
  store: Store
  t: Translate
  editable: boolean
  onConnect: (from: PortAddress, to: PortAddress) => void
}) {
  const canvas = useRef<HTMLDivElement>(null)
  const { workflow, viewport, ports, selectedNodeId, selectedEdgeId, connectingPort, dirty, preview, diagnostic } =
    useSyncExternalStore(store.subscribe, store.getSnapshot)
  const nodes = new Map(workflow.nodes.map(node => [node.nodeId, node]))
  const layouts = new Map(ports.map(port => [port.nodeId, port]))
  const previewDirty = new Map(preview?.dirtyNodes.map(node => [node.nodeId, node.status === 'dirty']))
  const { panX, panY, zoom } = viewport

  useEffect(() => {
    const element = canvas.current
    if (!element) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      const old = store.getSnapshot().viewport
      const rect = element.getBoundingClientRect()
      const x = event.clientX - rect.left
      const y = event.clientY - rect.top
      const zoom = clampZoom(old.zoom * Math.exp(-event.deltaY * (event.deltaMode === 0 ? 0.002 : 0.04)))
      const scale = zoom / old.zoom
      store.update({ viewport: { zoom, panX: x - (x - old.panX) * scale, panY: y - (y - old.panY) * scale } })
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => { element.removeEventListener('wheel', onWheel) }
  }, [store])

  function fit() {
    const element = canvas.current
    if (!element) return
    const left = Math.min(...workflow.nodes.map(node => node.ui?.x ?? 0))
    const top = Math.min(...workflow.nodes.map(node => node.ui?.y ?? 0))
    const right = Math.max(...workflow.nodes.map(node => (node.ui?.x ?? 0) + nodeWidth))
    const bottom = Math.max(...workflow.nodes.map((node) => {
      const layout = layouts.get(node.nodeId)
      return (node.ui?.y ?? 0) + nodeHeader + portHeight * Math.max(layout?.inputs.length ?? 0, layout?.outputs.length ?? 0)
    }))
    const zoom = clampZoom(Math.min((element.clientWidth - 32) / (right - left), (element.clientHeight - 32) / (bottom - top)))
    store.update({ viewport: { zoom, panX: (element.clientWidth - zoom * (left + right)) / 2,
      panY: (element.clientHeight - zoom * (top + bottom)) / 2 } })
  }

  function anchor(address: PortAddress, direction: 'inputs' | 'outputs'): Point | undefined {
    const ui = nodes.get(address.nodeId)?.ui
    const index = layouts.get(address.nodeId)?.[direction].findIndex(port => port.name === address.port) ?? -1
    if (!ui || index < 0) return
    return { x: ui.x + (direction === 'inputs' ? 0 : nodeWidth), y: ui.y + nodeHeader + portHeight * (index + 0.5) }
  }

  function cursor(event: PointerEvent): Point {
    const rect = canvas.current?.getBoundingClientRect()
    return { x: (event.clientX - (rect?.left ?? 0) - panX) / zoom, y: (event.clientY - (rect?.top ?? 0) - panY) / zoom }
  }

  function start(event: PointerEvent, action: () => void) {
    if (event.button !== 0 || !event.isPrimary) return
    event.stopPropagation()
    const element = canvas.current
    if (element && typeof element.setPointerCapture === 'function') element.setPointerCapture(event.pointerId)
    action()
  }

  function down(event: PointerEvent<HTMLDivElement>) {
    if (event.target !== event.currentTarget) return
    start(event, () => {
      store.update({ panning: { pointerId: event.pointerId, start: { x: event.clientX, y: event.clientY },
        origin: { x: panX, y: panY } }, selectedNodeId: null, selectedEdgeId: null })
    })
  }

  function drag(event: PointerEvent, node: Node) {
    start(event, () => {
      store.update({ selectedNodeId: node.nodeId, selectedEdgeId: null, draggingNode: {
        nodeId: node.nodeId, pointerId: event.pointerId, start: { x: event.clientX, y: event.clientY }, origin: node.ui ?? { x: 0, y: 0 },
      } })
    })
  }

  function move(event: PointerEvent) {
    const state = store.getSnapshot()
    const gesture = state.draggingNode ?? state.panning
    if (state.connectingPort?.pointerId === event.pointerId) {
      store.update({ connectingPort: { ...state.connectingPort, cursor: cursor(event) } })
    } else if (gesture?.pointerId === event.pointerId) {
      const dx = event.clientX - gesture.start.x
      const dy = event.clientY - gesture.start.y
      if (state.draggingNode) {
        store.moveNode(state.draggingNode.nodeId, { x: gesture.origin.x + dx / zoom, y: gesture.origin.y + dy / zoom })
      } else store.update({ viewport: { zoom, panX: gesture.origin.x + dx, panY: gesture.origin.y + dy } })
    }
  }

  function stop(event: PointerEvent, dropped = false) {
    const { panning, draggingNode, connectingPort } = store.getSnapshot()
    if ((panning ?? draggingNode ?? connectingPort)?.pointerId !== event.pointerId) return
    store.update({ panning: null, draggingNode: null, connectingPort: null })
    if (dropped && connectingPort && editable) {
      const hit = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(event.clientX, event.clientY) : null
      const target = targetPort(hit ?? event.target)
      if (target) onConnect(connectingPort, target)
    }
  }

  const source = connectingPort && anchor(connectingPort, 'outputs')

  function renderPorts(node: Node, items: readonly WorkflowCanvasPort[], direction: 'inputs' | 'outputs'): ReactNode {
    const input = direction === 'inputs'
    return <div className={css.ports}>
      {items.map(port => <button key={port.name} type="button" className={css.port}
        aria-label={t(input ? 'inputPort' : 'outputPort', { node: node.nodeId, port: port.name })}
        data-node-id={node.nodeId} data-input={input ? port.name : undefined}
        onPointerDown={input || !editable ? undefined : (event) => {
          start(event, () => { store.update({ connectingPort: { nodeId: node.nodeId, port: port.name,
            pointerId: event.pointerId, cursor: cursor(event) } }) })
        }}>
        <span>{port.name} · {port.dataType}</span>
        <small>{port.crs} · {port.unit}</small>
      </button>)}
    </div>
  }

  return <>
    <div className={css.controls}>
      <button type="button" onClick={fit}>{t('fitView')}</button>
      <button type="button" onClick={() => { store.update({ viewport: { panX: 0, panY: 0, zoom: 1 } }) }}>{t('resetZoom')}</button>
      <output>{t('zoomPercent', { zoom: Math.round(zoom * 100) })}</output>
    </div>
    <div ref={canvas} className={css.viewport} aria-label={t('canvasTitle')}
      onPointerDown={down} onPointerMove={move} onPointerUp={(event) => { stop(event, true) }}
      onPointerCancel={(event) => { stop(event) }} onLostPointerCapture={(event) => { stop(event) }}>
      <div className={css.plane} style={{ transform: `translate(${panX}px, ${panY}px) scale(${zoom})` }}>
        <svg className={css.wires} aria-hidden="true">
          {workflow.edges.map((edge) => {
            const from = anchor({ nodeId: edge.fromNodeId, port: edge.fromPort }, 'outputs')
            const to = anchor({ nodeId: edge.toNodeId, port: edge.toPort }, 'inputs')
            if (!from || !to) return null
            return <path key={edge.edgeId} data-edge-id={edge.edgeId}
              data-selected={selectedEdgeId === edge.edgeId} data-invalid={diagnostic?.diagnostic?.edgeId === edge.edgeId}
              d={wirePath(from, to)} onPointerDown={(event) => {
                event.stopPropagation()
                store.update({ selectedEdgeId: edge.edgeId, selectedNodeId: null })
              }} />
          })}
          {connectingPort && source && <path className={css.preview} d={wirePath(source, connectingPort.cursor)} />}
        </svg>
        {workflow.nodes.map((node) => {
          const layout = layouts.get(node.nodeId)
          const issue = diagnostic?.diagnostic
          return <article key={node.nodeId} className={css.node} data-selected={selectedNodeId === node.nodeId}
            style={{ left: node.ui?.x, top: node.ui?.y, width: nodeWidth }}>
            <button type="button" className={css.header} aria-pressed={selectedNodeId === node.nodeId}
              onPointerDown={(event) => { drag(event, node) }}
              onClick={() => { store.update({ selectedNodeId: node.nodeId, selectedEdgeId: null }) }}>
              <span>{node.nodeId} · {node.kind === 'tool' ? node.toolName : node.kind}</span>
              <small>{issue?.nodeId === node.nodeId ? diagnostic?.code : (previewDirty.get(node.nodeId) ?? dirty.get(node.nodeId)) ? t('dirty') : t('cleanNode')}</small>
            </button>
            <div className={css.portGrid}>
              {renderPorts(node, layout?.inputs ?? [], 'inputs')}
              {renderPorts(node, layout?.outputs ?? [], 'outputs')}
            </div>
          </article>
        })}
      </div>
    </div>
  </>
}
