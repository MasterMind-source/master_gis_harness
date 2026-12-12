import { useEffect, useRef, useState, type PointerEvent } from 'react'
import type { GisPreview, MapFeature, PreviewWindow } from '../types.ts'
import type { GisKey } from './locales.ts'

const height = 280
const colorFor = (index: number) => index === 0 ? '#176c82' : '#b24631'
type Drawing = { path: Path2D; polygon: boolean; feature: MapFeature }
type Drag = { x: number; y: number; moved: boolean }

export function MapView({ result, comparison, t, onLoadWindow }: {
  result: GisPreview
  comparison: GisPreview | null
  t: (key: GisKey) => string
  onLoadWindow?: (window: PreviewWindow) => void
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const drag = useRef<Drag | null>(null)
  const drawing = useRef<Drawing[]>([])
  const [scale, setScale] = useState(1)
  const [offset, setOffset] = useState<[number, number]>([0, 0])
  const [hidden, setHidden] = useState<string[]>([])
  const [selected, setSelected] = useState<MapFeature | null>(null)
  const files = comparison ? [result, comparison] : [result]

  useEffect(() => {
    const node = canvas.current
    const ctx = node?.getContext('2d')
    if (!node || !ctx || !result.bbox) return
    const box = result.bbox
    const other = comparison?.bbox ?? box
    const minX = Math.min(box[0] ?? 0, other[0] ?? 0), minY = Math.min(box[1] ?? 0, other[1] ?? 0)
    const maxX = Math.max(box[2] ?? 0, other[2] ?? 0), maxY = Math.max(box[3] ?? 0, other[3] ?? 0)
    function draw() {
      if (!node || !ctx) return
      const width = node.clientWidth
      const dpr = window.devicePixelRatio || 1
      const zoom = Math.min(Math.max(1, width - 36) / Math.max(maxX - minX, 1e-12), (height - 36) / Math.max(maxY - minY, 1e-12)) * scale
      const x = (value: number) => width / 2 + offset[0] + (value - (minX + maxX) / 2) * zoom
      const y = (value: number) => height / 2 + offset[1] - (value - (minY + maxY) / 2) * zoom
      node.width = Math.ceil(width * dpr)
      node.height = Math.ceil(height * dpr)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      drawing.current = []
      for (const [index, file] of (comparison ? [result, comparison] : [result]).entries()) {
        for (const layer of file.map?.layers ?? []) {
          if (hidden.includes(`${index}:${layer.name}`)) continue
          const color = colorFor(index)
          for (const feature of layer.features) {
            for (const shape of feature.shapes) {
              const path = new Path2D()
              for (const segment of shape.paths) {
                for (const [i, point] of segment.entries()) {
                  const px = x(point[0] ?? 0), py = y(point[1] ?? 0)
                  if (shape.kind === 'point') {
                    path.moveTo(px + 4, py)
                    path.arc(px, py, 4, 0, Math.PI * 2)
                  } else if (i === 0) path.moveTo(px, py)
                  else path.lineTo(px, py)
                }
                if (shape.kind === 'polygon') path.closePath()
              }
              ctx.strokeStyle = color
              ctx.lineWidth = 2
              if (shape.kind !== 'line') {
                ctx.fillStyle = shape.kind === 'polygon' ? color + '45' : color
                ctx.fill(path, 'evenodd')
              }
              ctx.stroke(path)
              drawing.current.push({ path, polygon: shape.kind === 'polygon', feature })
            }
          }
        }
      }
    }
    const observer = new ResizeObserver(draw)
    observer.observe(node)
    draw()
    return () => observer.disconnect()
  }, [result, comparison, scale, offset, hidden])

  const move = (event: PointerEvent<HTMLCanvasElement>) => {
    const current = drag.current
    if (!current) return
    const dx = event.clientX - current.x
    const dy = event.clientY - current.y
    if (!current.moved && Math.hypot(dx, dy) < 4) return
    drag.current = { x: event.clientX, y: event.clientY, moved: true }
    setOffset(([x, y]) => [x + dx, y + dy])
  }
  const select = (event: PointerEvent<HTMLCanvasElement>) => {
    const current = drag.current
    drag.current = null
    const ctx = event.currentTarget.getContext('2d')
    if (!current || current.moved || !ctx) return
    const rect = event.currentTarget.getBoundingClientRect()
    const dpr = window.devicePixelRatio || 1
    const x = (event.clientX - rect.left) * dpr
    const y = (event.clientY - rect.top) * dpr
    ctx.save()
    ctx.lineWidth = 10
    let next: MapFeature | null = null
    for (let i = drawing.current.length - 1; i >= 0; i--) {
      const row = drawing.current[i]
      if (row && (ctx.isPointInStroke(row.path, x, y) || (row.polygon && ctx.isPointInPath(row.path, x, y, 'evenodd')))) {
        next = row.feature
        break
      }
    }
    ctx.restore()
    setSelected(next)
  }
  const loadWindow = () => {
    const node = canvas.current
    const bounds = result.bbox
    if (!node || !bounds || bounds.length !== 4 || !onLoadWindow) return
    const [minX, minY, maxX, maxY] = bounds as [number, number, number, number]
    const width = node.clientWidth
    const zoom = Math.min(Math.max(1, width - 36) / Math.max(maxX - minX, 1e-12),
      (height - 36) / Math.max(maxY - minY, 1e-12)) * scale
    const [x, y] = [(minX + maxX) / 2 - offset[0] / zoom, (minY + maxY) / 2 + offset[1] / zoom]
    onLoadWindow({ west: x - width / 2 / zoom, east: x + width / 2 / zoom,
      south: y - height / 2 / zoom, north: y + height / 2 / zoom })
  }
  return <div data-testid="gis-map" style={{ minWidth: 0, display: 'grid', gap: 8 }}>
    <canvas aria-label={t('map')} ref={canvas} style={{ width: '100%', height, display: 'block', touchAction: 'none', background: '#edf4f7' }}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { x: event.clientX, y: event.clientY, moved: false }
      }} onPointerMove={move} onPointerUp={select} onPointerCancel={() => { drag.current = null }} />
    <div>
      <button aria-label={t('zoomIn')} data-testid="gis-map-zoom-in" onClick={() => setScale(value => Math.min(32, value * 1.25))}>+</button>
      <button aria-label={t('zoomOut')} onClick={() => setScale(value => Math.max(0.125, value / 1.25))}>−</button>
      {onLoadWindow && <button onClick={loadWindow}>{t('loadWindow')}</button>}
    </div>
    {files.flatMap((file, index) => file.map?.layers.map((layer) => {
      const key = `${index}:${layer.name}`
      return <label key={key} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <input data-testid="gis-map-layer-toggle" type="checkbox" checked={!hidden.includes(key)} onChange={() => {
          setSelected(null)
          setHidden(value => value.includes(key) ? value.filter(item => item !== key) : [...value, key])
        }} />
        <span aria-hidden="true" style={{ width: 8, height: 8, background: colorFor(index) }} />
        {file.name} / {layer.name}
      </label>
    }) ?? [])}
    {selected && <div data-testid="gis-map-feature" tabIndex={0}>
      <strong>{t('feature')} {selected.id}</strong>
      <dl>{Object.entries(selected.properties).map(([key, value]) => <div key={key}>
        <dt>{key}</dt><dd>{value === null ? '—' : String(value)}</dd>
      </div>)}</dl>
    </div>}
  </div>
}
