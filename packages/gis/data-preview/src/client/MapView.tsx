/** Adaptive offline Canvas 2D GIS map with metric graticule, dynamic scale bar, multi-layer compositing, swipe, and FID zoom. */
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent, type WheelEvent } from 'react'
import type { MapFeature, MapUnits, PreviewWindow } from '../types.ts'
import type { GisKey } from './locales.ts'
import type { CompareMode } from './view-state.ts'
import { SwipeDivider } from './SwipeDivider.tsx'
import css from './GisPreview.module.css'

export type LayerPalette = 'teal' | 'coral' | 'viridis' | 'categorical'

export interface MapLayerSpec {
  id: string
  label: string
  units?: MapUnits | null
  features: MapFeature[]
  visible: boolean
  opacity: number
  palette: LayerPalette
  bounds: PreviewWindow | null
}

const PALETTES: Record<LayerPalette, string[]> = {
  teal: ['#0f766e', '#14b8a6', '#0d9488', '#115e59', '#2dd4bf'],
  coral: ['#c2410c', '#ea580c', '#f97316', '#9a3412', '#fb923c'],
  viridis: ['#440154', '#3b528b', '#21918c', '#5ec962', '#fde725'],
  categorical: ['#0f766e', '#d97706', '#2563eb', '#be123c', '#7c3aed'],
}

export function paletteSwatch(palette: LayerPalette): string {
  return PALETTES[palette][0] ?? '#0f766e'
}

export function paletteSwatches(palette: LayerPalette): string[] {
  return PALETTES[palette]
}

function niceStep(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 1
  const exp = Math.floor(Math.log10(raw))
  const frac = raw / 10 ** exp
  const nice = frac <= 1.5 ? 1 : frac <= 3.5 ? 2 : frac <= 7.5 ? 5 : 10
  return nice * 10 ** exp
}

function formatMetricDistance(metres: number): string {
  if (metres >= 1000) {
    const km = metres / 1000
    return `${Number.isInteger(km) ? km : km.toFixed(1)} km`
  }
  if (metres >= 1) return `${Math.round(metres)} m`
  return `${metres.toFixed(2)} m`
}

function formatCoord(value: number, geographic: boolean): string {
  if (geographic) return `${value.toFixed(5)}°`
  return value.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })
}

function featureColor(feature: MapFeature, index: number, palette: LayerPalette): string {
  const colors = PALETTES[palette]
  if (palette === 'teal' || palette === 'coral') return colors[0] ?? '#0f766e'
  // Deterministic class index from first numeric property or feature index / FID
  const numeric = Object.values(feature.properties).find(v => typeof v === 'number' && Number.isFinite(v)) as number | undefined
  const bucket = numeric !== undefined
    ? Math.abs(Math.floor(numeric)) % colors.length
    : (Number.parseInt(feature.id, 10) || index) % colors.length
  return colors[Math.abs(bucket) % colors.length] ?? colors[0] ?? '#0f766e'
}

function hexAlpha(hex: string, alpha: number) {
  const clamped = Math.max(0, Math.min(1, alpha))
  const r = Number.parseInt(hex.slice(1, 3), 16)
  const g = Number.parseInt(hex.slice(3, 5), 16)
  const b = Number.parseInt(hex.slice(5, 7), 16)
  return `rgba(${r}, ${g}, ${b}, ${clamped.toFixed(3)})`
}

type ClipRect = { x: number; w: number }
type Drawing = { path: Path2D; polygon: boolean; feature: MapFeature }
type PaintedLayer = { drawings: Drawing[]; clipRect: ClipRect | undefined }
type PaintedCanvas = { canvas: HTMLCanvasElement; dpr: number; layers: PaintedLayer[] }
type LayerBuffer = { canvas: HTMLCanvasElement; drawings: Drawing[] }
type Viewport = { scale: number; offset: [number, number] }
type Drag = { x: number; y: number; moved: boolean }

function mergeBounds(layers: MapLayerSpec[], fallback: PreviewWindow | null, highlight: PreviewWindow | null): PreviewWindow {
  let west = Infinity
  let south = Infinity
  let east = -Infinity
  let north = -Infinity
  const include = (b: PreviewWindow | null) => {
    if (!b) return
    if (Number.isFinite(b.west)) west = Math.min(west, b.west)
    if (Number.isFinite(b.south)) south = Math.min(south, b.south)
    if (Number.isFinite(b.east)) east = Math.max(east, b.east)
    if (Number.isFinite(b.north)) north = Math.max(north, b.north)
  }
  include(fallback)
  for (const layer of layers) if (layer.visible) include(layer.bounds)
  include(highlight)
  if (!Number.isFinite(west) || !Number.isFinite(east)) return { west: 0, south: 0, east: 100, north: 100 }
  if (east <= west) { west -= 1; east += 1 }
  if (north <= south) { south -= 1; north += 1 }
  return { west, south, east, north }
}

interface ViewportTransform {
  width: number
  height: number
  zoom: number
  baseZoom: number
  centerX: number
  centerY: number
  toScreenX: (wx: number) => number
  toScreenY: (wy: number) => number
  toWorldX: (sx: number) => number
  toWorldY: (sy: number) => number
}

function computeTransform(
  width: number,
  height: number,
  bounds: PreviewWindow,
  scale: number,
  offset: [number, number],
): ViewportTransform {
  const pad = 42
  const spanX = Math.max(bounds.east - bounds.west, 1e-9)
  const spanY = Math.max(bounds.north - bounds.south, 1e-9)
  const baseZoom = Math.min(Math.max(1, width - pad * 2) / spanX, Math.max(1, height - pad * 2) / spanY)
  const zoom = baseZoom * scale
  const centerX = (bounds.west + bounds.east) / 2
  const centerY = (bounds.south + bounds.north) / 2
  const toScreenX = (wx: number) => width / 2 + offset[0] + (wx - centerX) * zoom
  const toScreenY = (wy: number) => height / 2 + offset[1] - (wy - centerY) * zoom
  const toWorldX = (sx: number) => centerX + (sx - width / 2 - offset[0]) / zoom
  const toWorldY = (sy: number) => centerY - (sy - height / 2 - offset[1]) / zoom
  return { width, height, zoom, baseZoom, centerX, centerY, toScreenX, toScreenY, toWorldX, toWorldY }
}

function readMapChrome(canvas: HTMLCanvasElement) {
  const style = getComputedStyle(canvas)
  const color = (token: string) => style.getPropertyValue(`--dsw-alias-${token}`).trim()
  return {
    background: color('bg-layer-3'),
    grid: color('border-l2'),
    gridLabel: color('label-secondary'),
    selection: color('state-warn-label'),
    selectionHalo: color('bg-overlay'),
  }
}

type MapChrome = ReturnType<typeof readMapChrome>

type SwipeBuffers = {
  canvas: HTMLCanvasElement
  width: number
  height: number
  dpr: number
  bounds: PreviewWindow
  viewport: Viewport
  layers: MapLayerSpec[]
  chrome: MapChrome
  left: LayerBuffer | undefined
  right: LayerBuffer | undefined
}

function prepareCanvas(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D, width: number, height: number, dpr: number) {
  const pixelsWide = Math.ceil(width * dpr)
  const pixelsHigh = Math.ceil(height * dpr)
  if (canvas.width !== pixelsWide) canvas.width = pixelsWide
  if (canvas.height !== pixelsHigh) canvas.height = pixelsHigh
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, pixelsWide / dpr, pixelsHigh / dpr)
}

/** Draws the grid and places labels in the canvas space clear of the map controls. */
function drawGraticule(ctx: CanvasRenderingContext2D, tf: ViewportTransform, geographic: boolean, chrome: MapChrome) {
  const worldLeft = tf.toWorldX(0)
  const worldRight = tf.toWorldX(tf.width)
  const worldTop = tf.toWorldY(0)
  const worldBottom = tf.toWorldY(tf.height)
  const step = niceStep(95 / tf.zoom)
  const startX = Math.ceil(worldLeft / step) * step
  const startY = Math.ceil(worldBottom / step) * step

  ctx.save()
  ctx.strokeStyle = chrome.grid
  ctx.lineWidth = 1
  ctx.fillStyle = chrome.gridLabel
  ctx.font = '10px ui-monospace, SFMono-Regular, monospace'
  ctx.textAlign = 'left'
  ctx.textBaseline = 'alphabetic'

  const labelInset = 6
  const longitudeBaseline = 12
  let nextLongitudeX = labelInset
  let longitudeBandBottom = longitudeBaseline
  let guard = 0
  for (let gx = startX; gx <= worldRight && guard < 40; gx += step, guard++) {
    const sx = tf.toScreenX(gx)
    ctx.beginPath()
    ctx.moveTo(sx, 0)
    ctx.lineTo(sx, tf.height)
    ctx.stroke()
    const label = geographic ? `${gx.toFixed(3)}°` : Math.round(gx).toLocaleString('en-US')
    const x = sx + 3
    const metrics = ctx.measureText(label)
    const right = x + Math.max(metrics.width, metrics.actualBoundingBoxRight)
    const bottom = longitudeBaseline + metrics.actualBoundingBoxDescent
    if (x - metrics.actualBoundingBoxLeft < nextLongitudeX || right > tf.width - labelInset ||
        longitudeBaseline - metrics.actualBoundingBoxAscent < 0 || bottom > tf.height) continue
    ctx.fillText(label, x, longitudeBaseline)
    nextLongitudeX = right + labelInset
    longitudeBandBottom = Math.max(longitudeBandBottom, bottom)
  }
  // The bottom band accommodates both the coordinate pill and the taller scale bar.
  const bottomControlsTop = tf.height - 44
  guard = 0
  for (let gy = startY; gy <= worldTop && guard < 40; gy += step, guard++) {
    const sy = tf.toScreenY(gy)
    ctx.beginPath()
    ctx.moveTo(0, sy)
    ctx.lineTo(tf.width, sy)
    ctx.stroke()
    const label = geographic ? `${gy.toFixed(3)}°` : Math.round(gy).toLocaleString('en-US')
    const y = sy - 3
    const metrics = ctx.measureText(label)
    if (labelInset - metrics.actualBoundingBoxLeft < 0 ||
        labelInset + Math.max(metrics.width, metrics.actualBoundingBoxRight) > tf.width - labelInset ||
        y - metrics.actualBoundingBoxAscent < longitudeBandBottom + 4 ||
        y + metrics.actualBoundingBoxDescent > bottomControlsTop) continue
    ctx.fillText(label, labelInset, y)
  }
  ctx.restore()
}

function buildFeaturePath(feature: MapFeature, tf: ViewportTransform): { path: Path2D; kind: 'point' | 'line' | 'polygon' }[] {
  const out: { path: Path2D; kind: 'point' | 'line' | 'polygon' }[] = []
  for (const shape of feature.shapes) {
    const path = new Path2D()
    for (const segment of shape.paths) {
      for (let i = 0; i < segment.length; i++) {
        const pt = segment[i]
        const px = tf.toScreenX(pt?.[0] ?? 0)
        const py = tf.toScreenY(pt?.[1] ?? 0)
        if (shape.kind === 'point') {
          path.moveTo(px + 4.5, py)
          path.arc(px, py, 4.5, 0, Math.PI * 2)
        } else if (i === 0) {
          path.moveTo(px, py)
        } else {
          path.lineTo(px, py)
        }
      }
      if (shape.kind === 'polygon') path.closePath()
    }
    out.push({ path, kind: shape.kind })
  }
  return out
}

function drawLayerGeometry(ctx: CanvasRenderingContext2D, layer: MapLayerSpec, tf: ViewportTransform): Drawing[] {
  const drawings: Drawing[] = []
  const alpha = Math.max(0.05, Math.min(1, layer.opacity))
  for (let i = 0; i < layer.features.length; i++) {
    const feature = layer.features[i]
    if (!feature) continue
    const color = featureColor(feature, i, layer.palette)
    for (const item of buildFeaturePath(feature, tf)) {
      ctx.strokeStyle = hexAlpha(color, alpha)
      ctx.lineWidth = item.kind === 'point' ? 1.75 : 2
      if (item.kind !== 'line') {
        ctx.fillStyle = hexAlpha(color, item.kind === 'polygon' ? alpha * 0.28 : alpha * 0.85)
        ctx.fill(item.path, 'evenodd')
      }
      ctx.stroke(item.path)
      drawings.push({ path: item.path, polygon: item.kind === 'polygon', feature })
    }
  }
  return drawings
}

function paintLayerBuffer(
  layer: MapLayerSpec | undefined, tf: ViewportTransform, dpr: number,
  document: Document, previous: LayerBuffer | undefined,
): LayerBuffer | undefined {
  if (!layer?.visible) return undefined
  const canvas = previous?.canvas ?? document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) return undefined
  prepareCanvas(canvas, ctx, tf.width, tf.height, dpr)
  return { canvas, drawings: drawLayerGeometry(ctx, layer, tf) }
}

function drawLayer(
  ctx: CanvasRenderingContext2D,
  layer: MapLayerSpec,
  tf: ViewportTransform,
  painted: PaintedCanvas,
  highlight: MapFeature | null,
  chrome: MapChrome,
  clipRect?: ClipRect,
  buffer?: LayerBuffer,
) {
  if (!layer.visible) return
  ctx.save()
  if (clipRect) {
    ctx.beginPath()
    ctx.rect(clipRect.x, 0, clipRect.w, tf.height)
    ctx.clip()
  }
  if (buffer) {
    const { canvas } = buffer
    ctx.drawImage(canvas, 0, 0, canvas.width / painted.dpr, canvas.height / painted.dpr)
  }
  const drawings = buffer?.drawings ?? drawLayerGeometry(ctx, layer, tf)
  painted.layers.push({ drawings, clipRect })
  if (highlight) drawHighlightedFeature(ctx, highlight, tf, chrome)
  ctx.restore()
}

function drawHighlightedFeature(ctx: CanvasRenderingContext2D, feature: MapFeature, tf: ViewportTransform, chrome: MapChrome) {
  ctx.save()
  for (const item of buildFeaturePath(feature, tf)) {
    ctx.strokeStyle = chrome.selectionHalo
    ctx.lineWidth = item.kind === 'point' ? 6 : 6.5
    ctx.stroke(item.path)
    ctx.strokeStyle = chrome.selection
    ctx.lineWidth = item.kind === 'point' ? 3 : 3.5
    if (item.kind !== 'line') {
      ctx.fillStyle = chrome.selection
      ctx.globalAlpha = item.kind === 'polygon' ? 0.28 : 1
      ctx.fill(item.path, 'evenodd')
      ctx.globalAlpha = 1
    }
    ctx.stroke(item.path)
  }
  ctx.restore()
}

export interface MapViewProps {
  crs: string
  layers: MapLayerSpec[]
  baseBounds: PreviewWindow | null
  selectedFid: string | null
  highlightedFeature: MapFeature | null
  highlightedBounds: PreviewWindow | null
  focusBounds: PreviewWindow | null
  focusNonce: number
  compareMode: CompareMode
  swipePos: number
  onSwipePosChange?: (pos: number) => void
  onSelectFeature?: (feature: MapFeature | null) => void
  onLoadWindow?: (window: PreviewWindow) => void
  onResetExtent?: () => void
  t: (key: GisKey) => string
}

/**
 * Paint the latest viewport once per animation frame. Picking uses the paths and clips from that paint.
 * @param props - Layers, viewport controls and selected feature.
 * @returns An interactive map with optional comparison.
 */
export function MapView({
  crs,
  layers,
  baseBounds,
  selectedFid,
  highlightedFeature,
  highlightedBounds,
  focusBounds,
  focusNonce,
  compareMode,
  swipePos,
  onSwipePosChange,
  onSelectFeature,
  onLoadWindow,
  onResetExtent,
  t,
}: MapViewProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const secondaryCanvasRef = useRef<HTMLCanvasElement>(null)
  const dragRef = useRef<Drag | null>(null)
  const paintedPrimary = useRef<PaintedCanvas | null>(null)
  const paintedSecondary = useRef<PaintedCanvas | null>(null)
  const swipeBuffers = useRef<SwipeBuffers | null>(null)
  const chromeRef = useRef<{ canvas: HTMLCanvasElement; chrome: MapChrome } | null>(null)
  const drawRef = useRef<(() => void) | null>(null)
  const frameRef = useRef<number | null>(null)

  const [size, setSize] = useState<[number, number]>([480, 360])
  const [viewport, setViewport] = useState<Viewport>({ scale: 1, offset: [0, 0] })
  const { scale, offset } = viewport
  const [cursor, setCursor] = useState<[number, number] | null>(null)

  const units = layers.find(layer => layer.id === 'primary')?.units
  const geographic = units?.kind === 'geographic'
  const worldBounds = useMemo(() => mergeBounds(layers, baseBounds, highlightedBounds), [layers, baseBounds, highlightedBounds])

  const effectiveCompareMode: CompareMode = layers.length >= 2 ? compareMode : 'overlay'
  const sideBySide = effectiveCompareMode === 'side-by-side'

  // Zoom & center smoothly onto a specific FID's bounds when focusNonce increments
  useEffect(() => {
    if (!focusBounds || focusNonce === 0) return
    const [w, h] = size
    const tfBase = computeTransform(w, h, worldBounds, 1, [0, 0])
    const fSpanX = Math.max(focusBounds.east - focusBounds.west, (worldBounds.east - worldBounds.west) * 0.04, 1e-6)
    const fSpanY = Math.max(focusBounds.north - focusBounds.south, (worldBounds.north - worldBounds.south) * 0.04, 1e-6)
    const targetZoom = Math.min((w * 0.62) / fSpanX, (h * 0.62) / fSpanY)
    const nextScale = Math.max(0.5, Math.min(64, targetZoom / tfBase.baseZoom))
    const actualZoom = tfBase.baseZoom * nextScale
    const fx = (focusBounds.west + focusBounds.east) / 2
    const fy = (focusBounds.south + focusBounds.north) / 2
    setViewport({ scale: nextScale, offset: [-(fx - tfBase.centerX) * actualZoom, (fy - tfBase.centerY) * actualZoom] })
  }, [focusBounds, focusNonce, size, worldBounds])

  const activeHighlight = useMemo(() => {
    if (highlightedFeature) return highlightedFeature
    if (!selectedFid) return null
    const primary = layers.find(layer => layer.id === 'primary') ?? layers[0]
    return primary?.features.find(feature => feature.id === selectedFid) ?? null
  }, [highlightedFeature, selectedFid, layers])

  const draw = useCallback(() => {
    const primary = canvasRef.current
    const ctx = primary?.getContext('2d')
    if (!primary || !ctx) return
    if (chromeRef.current?.canvas !== primary) chromeRef.current = { canvas: primary, chrome: readMapChrome(primary) }
    const { chrome } = chromeRef.current
    const dpr = window.devicePixelRatio || 1
    const drawWidth = Math.max(1, primary.clientWidth || size[0])
    const drawHeight = Math.max(1, primary.clientHeight || size[1])
    prepareCanvas(primary, ctx, drawWidth, drawHeight, dpr)
    ctx.fillStyle = chrome.background
    ctx.fillRect(0, 0, drawWidth, drawHeight)

    const tf = computeTransform(drawWidth, drawHeight, worldBounds, viewport.scale, viewport.offset)
    drawGraticule(ctx, tf, geographic, chrome)
    const painted: PaintedCanvas = { canvas: primary, dpr, layers: [] }
    paintedPrimary.current = painted
    paintedSecondary.current = null
    if (effectiveCompareMode !== 'swipe') swipeBuffers.current = null

    const highlightFor = (layer: MapLayerSpec) => activeHighlight && (
      layer.features.includes(activeHighlight) || (highlightedBounds && layer.id === 'primary')
    ) ? activeHighlight : null
    if (effectiveCompareMode === 'swipe' && layers.length >= 2) {
      const splitX = Math.round((drawWidth * swipePos) / 100)
      const [first, second, ...rest] = layers
      let buffers = swipeBuffers.current
      if (buffers?.canvas !== primary || buffers.width !== drawWidth || buffers.height !== drawHeight
          || buffers.dpr !== dpr || buffers.bounds !== worldBounds || buffers.viewport !== viewport
          || buffers.layers !== layers || buffers.chrome !== chrome) {
        buffers = {
          canvas: primary, width: drawWidth, height: drawHeight, dpr, bounds: worldBounds, viewport, layers, chrome,
          left: paintLayerBuffer(first, tf, dpr, primary.ownerDocument, buffers?.left),
          right: paintLayerBuffer(second, tf, dpr, primary.ownerDocument, buffers?.right),
        }
        swipeBuffers.current = buffers
      }
      if (first) drawLayer(ctx, first, tf, painted, highlightFor(first), chrome, { x: 0, w: splitX }, buffers.left)
      if (second) drawLayer(ctx, second, tf, painted, highlightFor(second), chrome, { x: splitX, w: drawWidth - splitX }, buffers.right)
      for (const extra of rest) drawLayer(ctx, extra, tf, painted, highlightFor(extra), chrome)
    } else if (effectiveCompareMode === 'side-by-side' && layers.length >= 2) {
      const first = layers[0]
      if (first) drawLayer(ctx, first, tf, painted, highlightFor(first), chrome)
      const secondary = secondaryCanvasRef.current
      const sctx = secondary?.getContext('2d')
      if (secondary && sctx) {
        const sw = Math.max(1, secondary.clientWidth || size[0])
        const sh = Math.max(1, secondary.clientHeight || size[1])
        prepareCanvas(secondary, sctx, sw, sh, dpr)
        sctx.fillStyle = chrome.background
        sctx.fillRect(0, 0, sw, sh)
        const stf = computeTransform(sw, sh, worldBounds, viewport.scale, viewport.offset)
        drawGraticule(sctx, stf, geographic, chrome)
        const secondaryPaint: PaintedCanvas = { canvas: secondary, dpr, layers: [] }
        paintedSecondary.current = secondaryPaint
        for (let i = 1; i < layers.length; i++) {
          const layer = layers[i]
          if (layer) drawLayer(sctx, layer, stf, secondaryPaint, highlightFor(layer), chrome)
        }
      }
    } else {
      for (const layer of layers) drawLayer(ctx, layer, tf, painted, highlightFor(layer), chrome)
    }
  }, [layers, worldBounds, viewport, size, geographic, activeHighlight, highlightedBounds, effectiveCompareMode, swipePos])

  const scheduleDraw = useCallback(() => {
    if (frameRef.current !== null) return
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null
      drawRef.current?.()
    })
  }, [])

  useEffect(() => {
    drawRef.current = draw
    scheduleDraw()
  }, [draw, scheduleDraw])

  // The primary canvas is replaced when entering or leaving side-by-side mode.
  useEffect(() => {
    const el = canvasRef.current
    if (!el) return
    const update = () => {
      const rect = el.getBoundingClientRect()
      const width = Math.round(rect.width)
      const height = Math.round(rect.height)
      if (width > 0 && height > 0) {
        setSize(previous => previous[0] === width && previous[1] === height ? previous : [width, height])
      }
      scheduleDraw()
    }
    const resize = new ResizeObserver(update)
    resize.observe(el)
    if (secondaryCanvasRef.current) resize.observe(secondaryCanvasRef.current)
    update()

    // ThemePresenter writes the palette and token overrides to body.
    const theme = new MutationObserver(() => {
      chromeRef.current = null
      scheduleDraw()
    })
    theme.observe(el.ownerDocument.body, { attributeFilter: ['data-ds-dark-theme', 'style'] })

    let resolution: MediaQueryList | undefined
    const watchResolution = () => {
      resolution?.removeEventListener('change', watchResolution)
      resolution = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
      resolution.addEventListener('change', watchResolution)
      scheduleDraw()
    }
    if (typeof window.matchMedia === 'function') watchResolution()
    return () => {
      resize.disconnect()
      theme.disconnect()
      resolution?.removeEventListener('change', watchResolution)
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current)
      frameRef.current = null
    }
  }, [sideBySide, scheduleDraw])

  // Dynamic scale bar metric calculation
  const scaleBar = useMemo(() => {
    const tf = computeTransform(size[0], size[1], worldBounds, scale, offset)
    if (!units) return null
    const targetPx = 92
    const factor = units.kind === 'projected' ? units.metersPerUnit : 1
    const nice = niceStep(targetPx * factor / tf.zoom)
    const px = Math.round(nice * tf.zoom / factor)
    const label = geographic ? `${nice < 0.01 ? nice.toFixed(4) : nice.toFixed(2)}°` : formatMetricDistance(nice)
    return { px, label }
  }, [size, worldBounds, scale, offset, geographic, units])

  const handlePointerMove = useCallback((event: PointerEvent<HTMLCanvasElement>) => {
    const node = event.currentTarget
    const rect = node.getBoundingClientRect()
    const sx = event.clientX - rect.left
    const sy = event.clientY - rect.top
    const tf = computeTransform(rect.width || size[0], rect.height || size[1], worldBounds, scale, offset)
    setCursor([tf.toWorldX(sx), tf.toWorldY(sy)])

    const current = dragRef.current
    if (!current) return
    const dx = event.clientX - current.x
    const dy = event.clientY - current.y
    if (!current.moved && Math.hypot(dx, dy) < 4) return
    dragRef.current = { x: event.clientX, y: event.clientY, moved: true }
    setViewport(previous => ({ ...previous, offset: [previous.offset[0] + dx, previous.offset[1] + dy] }))
  }, [size, worldBounds, scale, offset])

  const handlePointerUp = useCallback((event: PointerEvent<HTMLCanvasElement>) => {
    const current = dragRef.current
    dragRef.current = null
    const ctx = event.currentTarget.getContext('2d')
    if (!current || current.moved || !ctx) return
    const rect = event.currentTarget.getBoundingClientRect()
    const painted = event.currentTarget === secondaryCanvasRef.current ? paintedSecondary.current : paintedPrimary.current
    if (painted?.canvas !== event.currentTarget) return
    const x = event.clientX - rect.left
    const px = x * painted.dpr
    const py = (event.clientY - rect.top) * painted.dpr
    ctx.save()
    ctx.lineWidth = 12
    let hit: MapFeature | null = null
    hitLayers: for (let i = painted.layers.length - 1; i >= 0; i--) {
      const layer = painted.layers[i]
      if (!layer) continue
      const { clipRect: clip, drawings } = layer
      if (clip && (x < clip.x || x >= clip.x + clip.w)) continue
      for (let j = drawings.length - 1; j >= 0; j--) {
        const row = drawings[j]
        if (row && (ctx.isPointInStroke(row.path, px, py) || (row.polygon && ctx.isPointInPath(row.path, px, py, 'evenodd')))) {
          hit = row.feature
          break hitLayers
        }
      }
    }
    ctx.restore()
    onSelectFeature?.(hit)
  }, [onSelectFeature])

  const handleWheel = useCallback((event: WheelEvent<HTMLCanvasElement>) => {
    event.preventDefault()
    const factor = event.deltaY < 0 ? 1.2 : 1 / 1.2
    const rect = event.currentTarget.getBoundingClientRect()
    const sx = event.clientX - rect.left - rect.width / 2
    const sy = event.clientY - rect.top - rect.height / 2
    setViewport(({ scale: previous, offset: [ox, oy] }) => {
      const next = Math.max(0.2, Math.min(64, previous * factor))
      const ratio = next / previous
      return { scale: next, offset: [sx - (sx - ox) * ratio, sy - (sy - oy) * ratio] }
    })
  }, [])

  const resetView = useCallback(() => {
    setViewport({ scale: 1, offset: [0, 0] })
    onResetExtent?.()
  }, [onResetExtent])

  const emitVisibleWindow = useCallback(() => {
    const node = canvasRef.current
    if (!node || !onLoadWindow) return
    const w = node.clientWidth || size[0]
    const h = node.clientHeight || size[1]
    const tf = computeTransform(w, h, worldBounds, scale, offset)
    onLoadWindow({
      west: tf.toWorldX(0),
      east: tf.toWorldX(w),
      south: tf.toWorldY(h),
      north: tf.toWorldY(0),
    })
  }, [onLoadWindow, size, worldBounds, scale, offset])

  const coordText = cursor
    ? t(geographic ? 'geoCoordinates' : 'projectedCoordinates')
      .replace('{x}', formatCoord(cursor[0], geographic)).replace('{y}', formatCoord(cursor[1], geographic))
    : crs || t('unknownCount')

  const canvasProps = {
    className: css.mapCanvas,
    onPointerDown: (event: PointerEvent<HTMLCanvasElement>) => {
      event.currentTarget.setPointerCapture(event.pointerId)
      dragRef.current = { x: event.clientX, y: event.clientY, moved: false }
    },
    onPointerMove: handlePointerMove,
    onPointerUp: handlePointerUp,
    onPointerLeave: () => { setCursor(null) },
    onPointerCancel: () => { dragRef.current = null },
    onWheel: handleWheel,
  }
  const hud = <>
    <div className={css.mapHudBottomLeft} data-testid="gis-cursor-coords">{coordText}</div>
    {scaleBar && <div className={css.mapScaleBar} data-testid="gis-scale-bar">
      <span>{scaleBar.label}</span>
      <div className={css.scaleRule} style={{ width: scaleBar.px }} />
    </div>}
  </>

  return (
    <div data-testid="gis-map" className={css.body}>
      {!sideBySide && (
        <div className={css.mapToolbar}>
          <button type="button" className={`${css.btn} ${css.btnIcon}`} aria-label={t('zoomIn')} data-testid="gis-map-zoom-in"
            onClick={() => { setViewport(v => ({ ...v, scale: Math.min(64, v.scale * 1.35) })) }}>+</button>
          <button type="button" className={`${css.btn} ${css.btnIcon}`} aria-label={t('zoomOut')} data-testid="gis-map-zoom-out"
            onClick={() => { setViewport(v => ({ ...v, scale: Math.max(0.2, v.scale / 1.35) })) }}>−</button>
          <button type="button" className={css.btn} data-testid="gis-map-reset" onClick={resetView}>{t('resetView')}</button>
          {onLoadWindow && (
            <button type="button" className={css.btn} data-testid="gis-map-load-window" onClick={emitVisibleWindow}>{t('loadWindow')}</button>
          )}
        </div>
      )}
      {effectiveCompareMode === 'side-by-side' ? (
        <div className={css.sideBySideGrid} data-testid="gis-map-side-by-side">
          <div className={css.sideBySidePanel}>
            <span className={css.sideBySideLabel}>{layers[0]?.label ?? t('mapA')}</span>
            <div className={css.mapStageWrap}>
              <canvas ref={canvasRef} aria-label={t('map')} {...canvasProps} />
              {hud}
            </div>
          </div>
          <div className={css.sideBySidePanel}>
            <span className={css.sideBySideLabel}>{layers[1]?.label ?? t('mapB')}</span>
            <div className={css.mapStageWrap}>
              <canvas ref={secondaryCanvasRef} aria-label={`${t('map')} (${t('mapB')})`} {...canvasProps} />
            </div>
          </div>
        </div>
      ) : (
        <div className={css.mapStageWrap} data-testid="gis-map-stage">
          <canvas ref={canvasRef} aria-label={t('map')} {...canvasProps} />
          {effectiveCompareMode === 'swipe' && (
            <SwipeDivider
              position={swipePos}
              label={t('swipePosition')}
              onPositionChange={onSwipePosChange}
            />
          )}
          {hud}
        </div>
      )}

      {activeHighlight && (
        <div className={css.featureCard} data-testid="gis-map-feature">
          <details>
            <summary><strong>{t('feature')} #{activeHighlight.id}</strong></summary>
            <dl className={css.featureGrid}>
              {Object.entries(activeHighlight.properties).map(([key, value]) => (
                <div key={key}>
                  <dt>{key}</dt>
                  <dd>{value === null ? '—' : String(value)}</dd>
                </div>
              ))}
            </dl>
          </details>
          <button type="button" className={css.btn} aria-label={t('close')} onClick={() => onSelectFeature?.(null)}>×</button>
        </div>
      )}
    </div>
  )
}
