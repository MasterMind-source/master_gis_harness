/** Decoupled M2.5 / M2-UI+ GIS dataset workbench: Canvas 2D map, FID lookup, multi-layer/swipe, raster studio, and state persistence. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { maxSelectionFeatures } from '../click-back.ts'
import type {
  DatasetPreview,
  DatasetPreviewRequest,
  DatasetPreviewResult,
  MapFeature,
  PreviewWindow,
  RasterRequest,
} from '../types.ts'
import { SelectionButton, type AttachSelection } from './AttachSelection.tsx'
import type { RasterSelection, SelectionIntent } from '../types.ts'
import { MapView, paletteSwatch, paletteSwatches, type LayerPalette, type MapLayerSpec } from './MapView.tsx'
import { readWithBusyRetry } from './read-preview.ts'
import { zh, type GisKey } from './locales.ts'
import {
  restoreGisViewState,
  saveGisViewState,
  type CompareMode,
  type NoDataMaskMode,
  type StretchMode,
} from './view-state.ts'
import css from './GisPreview.module.css'

export type InspectDataset = (
  sessionId: SessionId,
  path: string,
  request: DatasetPreviewRequest,
  signal: AbortSignal,
) => Promise<DatasetPreviewResult>

type Metadata = Extract<DatasetPreview, { kind: 'metadata' }>
type VectorViewport = Extract<DatasetPreview, { kind: 'vector-viewport' }>
type VectorAttributes = Extract<DatasetPreview, { kind: 'vector-attributes' }>
type RasterView = Extract<DatasetPreview, { kind: 'raster' }>

type DatasetProps = {
  attach: AttachSelection
  sessionId: SessionId
  path: string
  signal: AbortSignal
  inspect: InspectDataset
  t: (key: GisKey) => string
}

interface OverlayLayerState {
  id: string
  path: string
  label: string
  revision: string
  sha256: string
  crs: string
  visible: boolean
  opacity: number
  palette: LayerPalette
  features: MapFeature[]
  bounds: PreviewWindow | null
}

const pageSize = 25
const maxOffset = 20000

const fmtNum = (value: number, digits = 0) => value.toLocaleString('en-US', { maximumFractionDigits: digits })

function errorMessage(code: string, t: DatasetProps['t']): string {
  if (code === 'TOO_LARGE') return t('datasetCap')
  return t(Object.hasOwn(zh, code) ? code as GisKey : 'READ_FAILED')
}

function nextReqId(counter: { current: number }, prefix: string): string {
  counter.current += 1
  return `${prefix}-${counter.current}`
}

function addFid(fids: string[], fid: string): string[] {
  return fids.length < maxSelectionFeatures && !fids.includes(fid) ? [...fids, fid] : fids
}

function toggleFid(fids: string[], fid: string): string[] {
  return fids.includes(fid) ? fids.filter(value => value !== fid) : addFid(fids, fid)
}

export function DatasetPane({ sessionId, path, signal, inspect, attach, t }: DatasetProps) {
  const [metadata, setMetadata] = useState<DatasetPreviewResult | null>(null)
  const [refreshNonce, setRefreshNonce] = useState(0)
  const retry = useCallback(() => {
    setMetadata(null)
    setRefreshNonce(v => v + 1)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const owned = AbortSignal.any([controller.signal, signal])
    void readWithBusyRetry(() => inspect(sessionId, path, { kind: 'metadata' }, owned), owned).then((result) => {
      if (!owned.aborted) setMetadata(result)
    })
    return () => { controller.abort() }
  }, [sessionId, path, signal, inspect, refreshNonce])

  return (
    <div data-testid="gis-dataset-view" className={css.body}>
      {!metadata && <p role="status" className={css.muted}>{t('loading')}</p>}
      {metadata?.ok && metadata.value.kind === 'metadata' && (
        <DatasetWorkbench
          key={metadata.value.revision}
          sessionId={sessionId}
          path={path}
          signal={signal}
          attach={attach}
          inspect={inspect}
          t={t}
          metadata={metadata.value}
          refresh={retry}
        />
      )}
      {metadata && (!metadata.ok || metadata.value.kind !== 'metadata') && (
        <div className={css.alert} role="alert">
          <span>{errorMessage(metadata.ok ? 'READ_FAILED' : metadata.code, t)} {!metadata.ok && <>({metadata.code})</>}</span>
          <button type="button" className={css.btn} onClick={retry}>{t('retry')}</button>
        </div>
      )}
    </div>
  )
}

function DatasetWorkbench({
  metadata,
  refresh,
  sessionId,
  path,
  signal,
  inspect,
  attach,
  t,
}: DatasetProps & { metadata: Metadata; refresh: () => void }) {
  const restored = useMemo(
    () => restoreGisViewState(sessionId, path, metadata.revision),
    [sessionId, path, metadata.revision],
  )
  const reqSeq = useRef(0)

  // Core selection state (restored ONLY when revision matched live metadata)
  const [layer, setLayer] = useState(() => {
    const candidate = restored?.layer ?? 0
    return candidate < metadata.layers.length ? candidate : 0
  })
  const [offset, setOffset] = useState(() => restored?.offset ?? 0)
  const [windowBounds, setWindowBounds] = useState<PreviewWindow | null>(() => restored?.window ?? null)

  // Vector styling & multi-layer compositing state
  const [primaryVisible, setPrimaryVisible] = useState(true)
  const [primaryOpacity, setPrimaryOpacity] = useState(0.9)
  const [primaryPalette, setPrimaryPalette] = useState<LayerPalette>('teal')
  const [overlays, setOverlays] = useState<OverlayLayerState[]>([])
  const [layerOrder, setLayerOrder] = useState<string[]>(['primary'])
  const [overlayInput, setOverlayInput] = useState(() => restored?.comparePath ?? '')
  const [overlayError, setOverlayError] = useState('')
  const [overlayLoading, setOverlayLoading] = useState(false)
  const [compareMode, setCompareMode] = useState<CompareMode>(() => restored?.compareMode ?? 'overlay')
  const [swipePos, setSwipePos] = useState(() => restored?.swipePos ?? 50)

  // Raster studio state
  const maxBands = metadata.raster?.bands ?? 1
  const [bands, setBands] = useState<number[]>(() => {
    const saved = restored?.bands
    if (saved && saved.every(b => b >= 1 && b <= maxBands)) return saved
    return [1]
  })
  const [stretchMode, setStretchMode] = useState<StretchMode>(() => restored?.stretchMode ?? 'percentile')
  const [stretchLow, setStretchLow] = useState(() => restored?.stretchLow ?? 2)
  const [stretchHigh, setStretchHigh] = useState(() => restored?.stretchHigh ?? 98)
  const [noDataMask, setNoDataMask] = useState<NoDataMaskMode>(() => restored?.noDataMask ?? 'transparent')
  const [compareRaster, setCompareRaster] = useState<{ path: string; view: RasterView; params: RasterSelection } | null>(null)
  const rasterSwipeDragging = useRef(false)
  const rasterStageRef = useRef<HTMLDivElement>(null)

  // Decoupled response state
  const [viewport, setViewport] = useState<VectorViewport | null>(null)
  const [viewportLoading, setViewportLoading] = useState(false)
  const [viewportError, setViewportError] = useState('')

  const [attributes, setAttributes] = useState<VectorAttributes | null>(null)
  const [attributesLoading, setAttributesLoading] = useState(false)
  const [attributesError, setAttributesError] = useState('')

  const [raster, setRaster] = useState<RasterView | null>(null)
  const [rasterLoading, setRasterLoading] = useState(false)
  const [rasterError, setRasterError] = useState('')
  const [rasterSelectionCleared, setRasterSelectionCleared] = useState(false)

  // Exact FID selection & zoom state
  const [selectedOverlay, setSelectedOverlay] = useState<OverlayLayerState | null>(null)
  const [selectedFids, setSelectedFids] = useState<string[]>([])
  const [selectedFid, setSelectedFid] = useState<string | null>(null)
  const [highlightedFeature, setHighlightedFeature] = useState<MapFeature | null>(null)
  const [highlightedBounds, setHighlightedBounds] = useState<PreviewWindow | null>(null)
  const [focusBounds, setFocusBounds] = useState<PreviewWindow | null>(null)
  const [focusNonce, setFocusNonce] = useState(0)
  const [fidNotice, setFidNotice] = useState('')
  const fidAbortRef = useRef<AbortController | null>(null)
  useEffect(() => () => fidAbortRef.current?.abort(), [])

  const selectedLayer = metadata.layers[layer]
  const isRaster = Boolean(metadata.raster)
  const isVector = !isRaster && Boolean(selectedLayer)
  const primaryCrs = isRaster ? (metadata.raster?.crs ?? '') : (selectedLayer?.crs ?? '')
  const primaryCrsKnown = isRaster ? Boolean(metadata.raster?.crsKnown) : Boolean(selectedLayer?.crsKnown)

  // Persist view state to same-origin sessionStorage
  useEffect(() => {
    saveGisViewState(sessionId, path, {
      schemaVersion: 1,
      revision: metadata.revision,
      layer,
      offset,
      window: windowBounds,
      bands,
      stretchMode,
      stretchLow,
      stretchHigh,
      noDataMask,
      comparePath: overlayInput,
      compareMode,
      swipePos,
    })
  }, [
    sessionId, path, metadata.revision, layer, offset, windowBounds, bands,
    stretchMode, stretchLow, stretchHigh, noDataMask, overlayInput, compareMode, swipePos,
  ])

  // 1. Decoupled Vector Viewport request (independent lane from attributes!)
  useEffect(() => {
    if (!isVector) return
    const controller = new AbortController()
    const owned = AbortSignal.any([controller.signal, signal])
    const requestId = nextReqId(reqSeq, 'vp')
    setViewportLoading(true)
    setViewportError('')
    void readWithBusyRetry(
      () => inspect(sessionId, path, {
        kind: 'vector-viewport',
        revision: metadata.revision,
        layer,
        window: windowBounds,
        requestId,
      }, owned),
      owned,
    ).then((result) => {
      if (isAborted(owned)) return
      setViewportLoading(false)
      if (!result.ok) {
        if (result.code === 'STALE' || result.code === 'CANCELLED') return
        if (result.code === 'CHANGED') { refresh(); return }
        setViewportError(result.code)
        return
      }
      if (result.value.kind === 'vector-viewport') setViewport(result.value)
    })
    return () => { controller.abort() }
  }, [isVector, sessionId, path, metadata.revision, layer, windowBounds, signal, inspect, refresh])

  // 2. Decoupled Vector Attributes request (independent lane from viewport!)
  useEffect(() => {
    if (!isVector) return
    const controller = new AbortController()
    const owned = AbortSignal.any([controller.signal, signal])
    const requestId = nextReqId(reqSeq, 'attr')
    setAttributesLoading(true)
    setAttributesError('')
    void readWithBusyRetry(
      () => inspect(sessionId, path, {
        kind: 'vector-attributes',
        revision: metadata.revision,
        layer,
        offset,
        limit: pageSize,
        requestId,
      }, owned),
      owned,
    ).then((result) => {
      if (isAborted(owned)) return
      setAttributesLoading(false)
      if (!result.ok) {
        if (result.code === 'STALE' || result.code === 'CANCELLED') return
        if (result.code === 'CHANGED') { refresh(); return }
        setAttributesError(result.code)
        return
      }
      if (result.value.kind === 'vector-attributes') setAttributes(result.value)
    })
    return () => { controller.abort() }
  }, [isVector, sessionId, path, metadata.revision, layer, offset, signal, inspect, refresh])

  // 3. Enhanced Raster request (window, bands, stretch, NoData mask)
  useEffect(() => {
    if (!isRaster) return
    const controller = new AbortController()
    const owned = AbortSignal.any([controller.signal, signal])
    const requestId = nextReqId(reqSeq, 'rst')
    setRasterLoading(true)
    setRasterError('')
    const request: RasterRequest = {
      kind: 'raster',
      revision: metadata.revision,
      bands,
      band: bands[0] ?? 1,
      window: windowBounds,
      maxWidth: 640,
      maxHeight: 420,
      stretch: stretchMode === 'percentile'
        ? { mode: 'percentile', low: stretchLow, high: stretchHigh }
        : { mode: stretchMode },
      noDataMask,
      requestId,
    }
    void readWithBusyRetry(() => inspect(sessionId, path, request, owned), owned).then((result) => {
      if (isAborted(owned)) return
      setRasterLoading(false)
      if (!result.ok) {
        if (result.code === 'STALE' || result.code === 'CANCELLED') return
        if (result.code === 'CHANGED') { refresh(); return }
        setRasterError(result.code)
        return
      }
      if (result.value.kind === 'raster') setRaster(result.value)
    })
    return () => { controller.abort() }
  }, [
    isRaster, sessionId, path, metadata.revision, bands, windowBounds,
    stretchMode, stretchLow, stretchHigh, noDataMask, signal, inspect, refresh,
  ])

  // 4. Exact FID lookup & zoom (bypasses 144-feature viewport sample!)
  const locateFid = useCallback(async (fid: string) => {
    if (!isVector) return
    fidAbortRef.current?.abort()
    const controller = new AbortController()
    fidAbortRef.current = controller
    const owned = AbortSignal.any([controller.signal, signal])
    if (selectedOverlay) setSelectedFids([])
    setSelectedOverlay(null)
    setHighlightedFeature(null)
    setSelectedFid(fid)
    setFidNotice('')
    const requestId = nextReqId(reqSeq, 'fid')
    const result = await readWithBusyRetry(
      () => inspect(sessionId, path, {
        kind: 'vector-feature',
        revision: metadata.revision,
        layer,
        fid,
        requestId,
      }, owned),
      owned,
    )
    if (isAborted(owned)) return
    if (!result.ok) {
      if (result.code !== 'STALE' && result.code !== 'CANCELLED') {
        setFidNotice(`${errorMessage(result.code, t)} (${result.code})`)
      }
      return
    }
    if (result.value.kind === 'vector-feature') {
      const { feature } = result.value
      if (!feature || feature.id !== fid) {
        setFidNotice(t('fidNotFound'))
        return
      }
      setHighlightedFeature(feature)
      setSelectedFids(fids => addFid(fids, feature.id))
      setHighlightedBounds(result.value.bounds)
      if (result.value.bounds) {
        setFocusBounds(result.value.bounds)
        setFocusNonce(v => v + 1)
      }
      setFidNotice(`${t('fidLocated')} #${fid}`)
    }
  }, [isVector, sessionId, path, metadata.revision, layer, signal, inspect, selectedOverlay, t])

  // 5. Add overlay/comparison layer (vector or raster, enforcing known CRS!)
  const addOverlay = useCallback(async () => {
    const targetPath = overlayInput.trim()
    if (!targetPath) return
    setOverlayError('')
    setOverlayLoading(true)
    const controller = new AbortController()
    const owned = AbortSignal.any([controller.signal, signal])
    try {
      const metaRes = await readWithBusyRetry(() => inspect(sessionId, targetPath, { kind: 'metadata' }, owned), owned)
      if (isAborted(owned)) return
      if (!metaRes.ok || metaRes.value.kind !== 'metadata') {
        setOverlayError(metaRes.ok ? 'READ_FAILED' : metaRes.code)
        return
      }
      const otherMeta = metaRes.value
      if (isVector) {
        const otherLayer = otherMeta.layers[0]
        if (!otherLayer) { setOverlayError('FORMAT'); return }
        if (!primaryCrsKnown || !otherLayer.crsKnown) {
          setOverlayError('UNKNOWN_CRS')
          return
        }
        const vpRes = await readWithBusyRetry(() => inspect(sessionId, targetPath, {
          kind: 'vector-viewport',
          revision: otherMeta.revision,
          layer: 0,
          window: null,
          targetCrs: primaryCrs,
          requestId: nextReqId(reqSeq, 'ovp'),
        }, owned), owned)
        if (isAborted(owned)) return
        if (!vpRes.ok || vpRes.value.kind !== 'vector-viewport') {
          setOverlayError(vpRes.ok ? 'READ_FAILED' : vpRes.code)
          return
        }
        const id = `overlay:${targetPath}`
        const nextOverlay: OverlayLayerState = {
          id,
          path: targetPath,
          sha256: otherMeta.sha256,
          label: `${otherMeta.name} / ${otherLayer.name}`,
          revision: otherMeta.revision,
          crs: vpRes.value.crs,
          visible: true,
          opacity: 0.85,
          palette: overlays.length % 2 === 0 ? 'coral' : 'categorical',
          features: vpRes.value.features,
          bounds: vpRes.value.bounds ?? otherLayer.bounds,
        }
        setOverlays(prev => [...prev.filter(item => item.id !== id), nextOverlay])
        setLayerOrder(prev => prev.includes(id) ? prev : [...prev, id])
      } else if (isRaster) {
        if (!otherMeta.raster) { setOverlayError('FORMAT'); return }
        if (!primaryCrsKnown || !otherMeta.raster.crsKnown) {
          setOverlayError('UNKNOWN_CRS')
          return
        }
        const rstRes = await readWithBusyRetry(() => inspect(sessionId, targetPath, {
          kind: 'raster',
          revision: otherMeta.revision,
          bands: [1],
          band: 1,
          targetCrs: primaryCrs,
          maxWidth: 640,
          maxHeight: 420,
          stretch: stretchMode === 'percentile'
            ? { mode: 'percentile', low: stretchLow, high: stretchHigh }
            : { mode: stretchMode },
          noDataMask,
          requestId: nextReqId(reqSeq, 'orst'),
        }, owned), owned)
        if (isAborted(owned)) return
        if (!rstRes.ok || rstRes.value.kind !== 'raster') {
          setOverlayError(rstRes.ok ? 'READ_FAILED' : rstRes.code)
          return
        }
        setCompareRaster({ path: targetPath, view: rstRes.value, params: {
          path: targetPath, sha256: otherMeta.sha256, bands: [1], window: null, noDataMask,
          stretch: stretchMode === 'percentile' ? { mode: stretchMode, low: stretchLow, high: stretchHigh } : { mode: stretchMode },
        } })
        if (compareMode === 'overlay') setCompareMode('swipe')
      }
    } finally {
      if (!owned.aborted) setOverlayLoading(false)
    }
  }, [
    overlayInput, signal, inspect, sessionId, isVector, isRaster, primaryCrsKnown,
    primaryCrs, overlays.length, stretchMode, stretchLow, stretchHigh, noDataMask, compareMode,
  ])

  // Build ordered MapLayerSpec list for Canvas 2D compositing
  const orderedMapLayers = useMemo<MapLayerSpec[]>(() => {
    const primarySpec: MapLayerSpec = {
      id: 'primary',
      label: `${metadata.name} / ${selectedLayer?.name ?? ''}`,
      features: viewport?.features ?? [],
      visible: primaryVisible,
      opacity: primaryOpacity,
      palette: primaryPalette,
      bounds: viewport?.bounds ?? selectedLayer?.bounds ?? null,
    }
    const lookup = new Map<string, MapLayerSpec>([['primary', primarySpec]])
    for (const ov of overlays) {
      lookup.set(ov.id, {
        id: ov.id,
        label: ov.label,
        features: ov.features,
        visible: ov.visible,
        opacity: ov.opacity,
        palette: ov.palette,
        bounds: ov.bounds,
      })
    }
    const result: MapLayerSpec[] = []
    for (const id of layerOrder) {
      const item = lookup.get(id)
      if (item) result.push(item)
    }
    for (const [id, item] of lookup.entries()) {
      if (!layerOrder.includes(id)) result.push(item)
    }
    return result
  }, [metadata.name, selectedLayer, viewport, primaryVisible, primaryOpacity, primaryPalette, overlays, layerOrder])

  const moveLayer = (id: string, delta: -1 | 1) => {
    setLayerOrder((prev) => {
      const idx = prev.indexOf(id)
      const nextIdx = idx + delta
      if (idx < 0 || nextIdx < 0 || nextIdx >= prev.length) return prev
      const copy = [...prev]
      const [moved] = copy.splice(idx, 1)
      if (moved) copy.splice(nextIdx, 0, moved)
      return copy
    })
  }

  const removeOverlay = (id: string) => {
    setOverlays(prev => prev.filter(item => item.id !== id))
    setLayerOrder(prev => prev.filter(item => item !== id))
  }

  const updateLayerProp = (id: string, patch: Partial<Pick<OverlayLayerState, 'visible' | 'opacity' | 'palette'>>) => {
    if (id === 'primary') {
      if (patch.visible !== undefined) setPrimaryVisible(patch.visible)
      if (patch.opacity !== undefined) setPrimaryOpacity(patch.opacity)
      if (patch.palette !== undefined) setPrimaryPalette(patch.palette)
      return
    }
    setOverlays(prev => prev.map(item => item.id === id ? { ...item, ...patch } : item))
  }

  const verifiedScience = metadata.scienceStatus === 'VERIFIED' && metadata.source.verified
  const totalRows = attributes?.totalRows ?? selectedLayer?.featureCount ?? null
  const lastOffset = totalRows === null
    ? (attributes?.more ? offset + pageSize : offset)
    : Math.min(maxOffset, Math.floor(Math.max(0, totalRows - 1) / pageSize) * pageSize)
  const hasMorePages = offset < Math.min(maxOffset, lastOffset)
  const shownPage = Math.floor(offset / pageSize) + 1
  const shownRange = attributes?.rows.length ? `${fmtNum(offset + 1)}–${fmtNum(offset + attributes.rows.length)}` : attributes ? '0' : ''

  const intent: SelectionIntent | undefined = isVector && selectedFids.length > 0
    && (!selectedOverlay || overlays.some(item => item.features === selectedOverlay.features))
    ? { kind: 'vector', path: selectedOverlay?.path ?? path, sha256: selectedOverlay?.sha256 ?? metadata.sha256,
      layer: selectedOverlay ? 0 : layer, fids: selectedFids, revision: selectedOverlay?.revision ?? metadata.revision }
    : isRaster && raster && !rasterLoading && !rasterError
      ? { kind: 'raster', left: { path, sha256: metadata.sha256, bands, window: windowBounds, noDataMask,
        stretch: stretchMode === 'percentile' ? { mode: stretchMode, low: stretchLow, high: stretchHigh } : { mode: stretchMode } },
      ...(compareRaster ? { right: compareRaster.params } : {}),
      mode: compareRaster ? (compareMode === 'side-by-side' ? 'side-by-side' : 'swipe') : 'single', position: swipePos }
      : undefined
  const activeHistogram = raster?.histogram[0] ?? []
  const maxHistBin = Math.max(1, ...activeHistogram)
  const clearVectorSelection = () => {
    fidAbortRef.current?.abort()
    setSelectedOverlay(null)
    setSelectedFids([])
    setSelectedFid(null)
    setHighlightedFeature(null)
    setHighlightedBounds(null)
    setFidNotice('')
  }

  return (
    <>
      {intent && (intent.kind === 'raster' && rasterSelectionCleared
        ? <button type="button" className={css.btn} onClick={() => { setRasterSelectionCleared(false) }}>
          {t('selectionCurrentRaster')}
        </button>
        : <SelectionButton key={JSON.stringify([sessionId, intent])} {...{ sessionId, intent, attach, signal, t }}
          details={intent.kind === 'vector'
            ? { layer: selectedOverlay?.label ?? selectedLayer?.name,
              crs: selectedOverlay?.crs ?? (selectedLayer?.crsKnown ? selectedLayer.crs : undefined) }
            : { bounds: raster?.bounds, crs: raster?.crs }}
          onReselect={() => {
            if (intent.kind === 'raster') {
              setRasterSelectionCleared(true)
              return
            }
            clearVectorSelection()
          }}
          label={intent.kind === 'vector'
            ? (selectedOverlay?.label ?? metadata.name + ' / ' + (selectedLayer?.name ?? String(layer)))
              + ' · ' + t('selectionFeatures').replace('{count}', String(intent.fids.length))
            : metadata.name + ' / ' + stretchMode + (compareRaster ? ' ↔ ' + compareRaster.path : '')} />)}
      {intent?.kind === 'vector' && <button type="button" className={css.btn} onClick={clearVectorSelection}>
        {t('selectionReselect')}
      </button>}
      {/* Compact Professional Artifact Header */}
      <section className={css.card} data-testid="gis-artifact-header">
        <div className={css.headerBlock}>
          <div className={css.headerTitleRow}>
            <h3 className={css.fileName}>{metadata.name}</h3>
            <div className={css.badgeRow}>
              <span className={css.badge}>{metadata.format} · {fmtNum(metadata.bytes / 1048576, 2)} {t('sizeUnit')}</span>
              <span className={`${css.badge} ${primaryCrsKnown ? css.badgeCrs : css.badgeUnknown}`} data-testid="gis-crs-badge">
                {primaryCrsKnown ? primaryCrs : `${t('crs')}: ${t('unknownCount')}`}
              </span>
              <span
                className={`${css.badge} ${verifiedScience ? css.badgeVerified : css.badgeUnknown}`}
                data-testid="gis-science-badge"
              >
                {verifiedScience ? t('scienceVerified') : t('scienceUnknown')}
              </span>
            </div>
          </div>

          <div className={css.muted} data-testid="gis-spatial-summary">
            {isVector && selectedLayer && (
              <>
                {selectedLayer.geometry} · {t('featureTotal')}: {totalRows === null ? t('unknownCount') : fmtNum(totalRows)}
                {selectedLayer.bounds && (
                  <>
                    {' · '}{t('axisX')}{' '}
                    {fmtNum(selectedLayer.bounds.west, 2)}…{fmtNum(selectedLayer.bounds.east, 2)}
                    {' · '}{t('axisY')}{' '}
                    {fmtNum(selectedLayer.bounds.south, 2)}…{fmtNum(selectedLayer.bounds.north, 2)}
                  </>
                )}
              </>
            )}
            {isRaster && metadata.raster && (
              <>
                {metadata.raster.width} × {metadata.raster.height} · {metadata.raster.bands} {t('band')} · {metadata.raster.dataType}
                {metadata.raster.resolution && <> · {metadata.raster.resolution.map(v => Number(v.toPrecision(5))).join(' × ')}</>}
              </>
            )}
          </div>

          {restored && (
            <div className={css.notice} data-testid="gis-view-restored">{t('viewRestored')}</div>
          )}

          <details className={css.evidenceDetails} data-testid="gis-provenance-drawer">
            <summary className={css.evidenceSummary}>{t('evidenceDrawer')}</summary>
            <dl className={css.evidenceGrid}>
              <div><dt>{t('session')}</dt><dd>{metadata.source.sessionId}</dd></div>
              <div><dt>{t('call')}</dt><dd>{metadata.source.callId ?? t('unknown')}</dd></div>
              <div><dt>{t('qc')}</dt><dd>{metadata.source.qc ?? t('unknown')}</dd></div>
              <div><dt>{t('verifiedBinding')}</dt><dd>{verifiedScience ? t('bindingVerified') : t('bindingUnknown')}</dd></div>
              <div><dt>{t('hash')}</dt><dd>{metadata.sha256}</dd></div>
              <div><dt>{t('recordedHash')}</dt><dd>{metadata.source.recordedHash ?? t('unknown')}</dd></div>
            </dl>
          </details>
        </div>
      </section>

      {/* VECTOR WORKBENCH */}
      {isVector && selectedLayer && (
        <>
          <section className={`${css.card} ${css.body}`} aria-label={t('mapSample')}>
            <div className={css.headerTitleRow}>
              <div className={css.controlRow}>
                <label className={css.fieldLabel}>
                  <span>{t('currentLayer')}</span>
                  <select
                    className={css.select}
                    data-testid="gis-layer-select"
                    value={layer}
                    onChange={(e) => {
                      clearVectorSelection()
                      setAttributes(null)
                      setViewport(null)
                      setLayer(Number(e.target.value))
                      setOffset(0)
                      setWindowBounds(null)
                    }}
                  >
                    {metadata.layers.map((item, idx) => <option key={idx} value={idx}>{item.name}</option>)}
                  </select>
                </label>
                {viewport && (
                  <span className={css.muted} data-testid="gis-map-sample">
                    {fmtNum(viewport.features.length)} {t('sampledFeatures')}
                    {viewport.sampleLimited ? ` · ${t('sampleLimited')}` : ''}
                  </span>
                )}
              </div>

              {fidNotice && <div className={css.notice} data-testid="gis-fid-status">{fidNotice}</div>}
              {orderedMapLayers.length >= 2 && (
                <div className={css.controlRow} role="group" aria-label={t('compareMode')}>
                  {(['overlay', 'swipe', 'side-by-side'] as CompareMode[]).map(mode => (
                    <button
                      key={mode}
                      type="button"
                      data-testid={`gis-compare-mode-${mode}`}
                      className={`${css.btn} ${compareMode === mode ? css.btnActive : ''}`}
                      onClick={() => { setCompareMode(mode) }}
                    >
                      {mode === 'overlay' ? t('modeOverlay') : mode === 'swipe' ? t('modeSwipe') : t('modeSideBySide')}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {viewportLoading && <span role="status" className={css.muted}>{t('loading')}</span>}
            {viewportError && (
              <div className={css.alert} role="alert">
                <span>{errorMessage(viewportError, t)} ({viewportError})</span>
              </div>
            )}

            <MapView
              crs={viewport?.crs || selectedLayer.crs}
              layers={orderedMapLayers}
              baseBounds={viewport?.bounds ?? selectedLayer.bounds}
              selectedFid={selectedFid}
              highlightedFeature={highlightedFeature}
              highlightedBounds={highlightedBounds}
              focusBounds={focusBounds}
              focusNonce={focusNonce}
              compareMode={compareMode}
              swipePos={swipePos}
              onSwipePosChange={setSwipePos}
              onSelectFeature={(feature) => {
                if (!feature) return
                fidAbortRef.current?.abort()
                const overlay = overlays.find(item => item.features.includes(feature)) ?? null
                const sameLayer = overlay === selectedOverlay
                const deselected = sameLayer && selectedFids.includes(feature.id)
                setSelectedFids(fids => toggleFid(sameLayer ? fids : [], feature.id))
                setSelectedOverlay(overlay)
                setSelectedFid(deselected ? null : feature.id)
                setHighlightedFeature(deselected ? null : feature)
                setHighlightedBounds(null)
              }}
              onLoadWindow={(next) => { setWindowBounds(next) }}
              onResetExtent={() => { setWindowBounds(null) }}
              t={t}
            />

            {/* Multi-Layer Compositing & Legend */}
            <div className={css.layerList} data-testid="gis-layer-panel">
              <div className={css.controlRow}>
                <input
                  data-testid="gis-overlay-path"
                  className={css.input}
                  style={{ flex: '1 1 200px' }}
                  placeholder={t('addOverlayPlaceholder')}
                  value={overlayInput}
                  onChange={(e) => { setOverlayInput(e.target.value) }}
                  onKeyDown={(e) => { if (e.key === 'Enter') void addOverlay() }}
                />
                <button
                  type="button"
                  data-testid="gis-overlay-add"
                  className={`${css.btn} ${css.btnPrimary}`}
                  disabled={overlayLoading || !overlayInput.trim()}
                  onClick={() => void addOverlay()}
                >
                  {t('compare')}
                </button>
              </div>
              {overlayError && (
                <div className={css.alert} role="alert" data-testid="gis-overlay-error">
                  <span>{errorMessage(overlayError, t)} ({overlayError})</span>
                </div>
              )}
              {orderedMapLayers.map((spec, idx) => (
                <div key={spec.id} className={css.layerItem} data-testid={`gis-layer-item-${idx}`}>
                  <input
                    type="checkbox"
                    data-testid="gis-map-layer-toggle"
                    checked={spec.visible}
                    onChange={(e) => { updateLayerProp(spec.id, { visible: e.target.checked }) }}
                  />
                  <span className={css.swatch} style={{ background: paletteSwatch(spec.palette) }} />
                  <span className={css.layerName}>{spec.label}</span>
                  <label className={css.fieldLabel}>
                    <span>{t('opacity')}</span>
                    <input
                      type="range"
                      min={0.1}
                      max={1}
                      step={0.05}
                      value={spec.opacity}
                      data-testid={`gis-layer-opacity-${idx}`}
                      style={{ width: 64 }}
                      onChange={(e) => { updateLayerProp(spec.id, { opacity: Number(e.target.value) }) }}
                    />
                  </label>
                  <select
                    className={css.select}
                    aria-label={t('palette')}
                    data-testid={`gis-layer-palette-${idx}`}
                    value={spec.palette}
                    onChange={(e) => { updateLayerProp(spec.id, { palette: e.target.value as LayerPalette }) }}
                  >
                    <option value="teal">{t('paletteTeal')}</option>
                    <option value="coral">{t('paletteCoral')}</option>
                    <option value="viridis">{t('paletteViridis')}</option>
                    <option value="categorical">{t('paletteCategorical')}</option>
                  </select>
                  <button type="button" className={`${css.btn} ${css.btnIcon}`} title={t('moveUp')} disabled={idx === 0}
                    onClick={() => { moveLayer(spec.id, -1) }}>↑</button>
                  <button type="button" className={`${css.btn} ${css.btnIcon}`} title={t('moveDown')} disabled={idx === orderedMapLayers.length - 1}
                    onClick={() => { moveLayer(spec.id, 1) }}>↓</button>
                  {spec.id !== 'primary' && (
                    <button type="button" className={css.btn} onClick={() => { removeOverlay(spec.id) }}>{t('removeLayer')}</button>
                  )}
                </div>
              ))}
              <div className={css.legendBar} data-testid="gis-legend">
                <strong>{t('legend')}</strong>
                {orderedMapLayers.filter(l => l.visible).map(spec => (
                  <span key={spec.id} className={css.legendChip}>
                    {paletteSwatches(spec.palette).slice(0, spec.palette === 'teal' || spec.palette === 'coral' ? 1 : 5).map((hex, i) => (
                      <span key={i} className={css.swatch} style={{ background: hex, opacity: spec.opacity }} />
                    ))}
                    <span>{spec.label}</span>
                  </span>
                ))}
              </div>
            </div>
          </section>

          {/* DECOUPLED PAGINATED ATTRIBUTE TABLE */}
          <section className={`${css.card} ${css.attributes}`} aria-label={t('rows')}>
            <div className={css.headerTitleRow}>
              <strong>{t('rows')}</strong>
              <span className={css.muted}>{t('fullLayerOrder')}</span>
              <div className={css.controlRow}>
                <span data-testid="gis-attribute-page" className={css.muted}>
                  {t('page')} {fmtNum(shownPage)}{shownRange && <> · {t('recordsShown')} {shownRange}</>}
                </span>
                <button
                  type="button"
                  className={css.btn}
                  data-testid="gis-attr-prev"
                  disabled={!offset}
                  onClick={() => { setOffset(o => Math.max(0, o - pageSize)) }}
                >
                  {t('previous')}
                </button>
                <button
                  type="button"
                  className={css.btn}
                  data-testid="gis-attr-next"
                  disabled={!hasMorePages}
                  onClick={() => { setOffset(o => Math.min(maxOffset, lastOffset, o + pageSize)) }}
                >
                  {t('next')}
                </button>
              </div>
            </div>
            {attributesLoading && <span role="status" className={css.muted}>{t('loading')}</span>}
            {attributesError && (
              <div className={css.alert} role="alert">
                <span>{errorMessage(attributesError, t)} ({attributesError})</span>
              </div>
            )}
            {attributes && (
              <div className={css.tableWrap}>
                <table data-testid="gis-attribute-table" className={css.table}>
                  <thead>
                    <tr>
                      <th scope="col">{t('locateFid')}</th>
                      <th scope="col">{t('fidColumn')}</th>
                      {attributes.fields.map((field, idx) => (
                        <th key={idx} scope="col" title={field.type}>{field.name}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {attributes.rows.map((row) => {
                      const active = !selectedOverlay && selectedFids.includes(row.id)
                      const atLimit = !selectedOverlay && !active && selectedFids.length >= maxSelectionFeatures
                      return (
                        <tr
                          key={row.id}
                          data-testid={`gis-attr-row-${row.id}`}
                          className={active ? css.tableRowSelected : undefined}
                          onClick={() => void locateFid(row.id)}
                        >
                          <td>
                            <input
                              type="checkbox"
                              aria-label={t('selectionFid').replace('{id}', row.id)}
                              checked={active}
                              disabled={attributesLoading || atLimit}
                              onClick={(event) => { event.stopPropagation() }}
                              onChange={() => {
                                fidAbortRef.current?.abort()
                                if (selectedOverlay) clearVectorSelection()
                                setSelectedFids(fids => toggleFid(selectedOverlay ? [] : fids, row.id))
                                if (active && selectedFid === row.id) {
                                  setSelectedFid(null)
                                  setHighlightedFeature(null)
                                  setHighlightedBounds(null)
                                }
                              }}
                            />
                            <button
                              type="button"
                              className={css.btn}
                              data-testid={`gis-fid-zoom-${row.id}`}
                              onClick={(e) => { e.stopPropagation(); void locateFid(row.id) }}
                            >
                              {t('locateFid')}
                            </button>
                          </td>
                          <td>{row.id}</td>
                          {row.values.map((val, idx) => <td key={idx}>{val === null ? '—' : String(val)}</td>)}
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}

      {/* RASTER STUDIO WORKBENCH */}
      {isRaster && metadata.raster && (
        <section className={`${css.card} ${css.body}`} aria-label={t('raster')} data-testid="gis-raster-studio">
          <div className={css.controlRow}>
            {maxBands >= 3 && (
              <label className={css.fieldLabel}>
                <span>{t('bandMode')}</span>
                <select
                  className={css.select}
                  data-testid="gis-raster-band-mode"
                  value={bands.length === 3 ? 'rgb' : 'single'}
                  onChange={(e) => { setBands(e.target.value === 'rgb' ? [1, 2, 3] : [bands[0] ?? 1]) }}
                >
                  <option value="single">{t('bandSingle')}</option>
                  <option value="rgb">{t('bandRgb')}</option>
                </select>
              </label>
            )}

            {bands.length === 1 ? (
              <label className={css.fieldLabel}>
                <span>{t('band')}</span>
                <select
                  className={css.select}
                  data-testid="gis-raster-band-1"
                  value={bands[0] ?? 1}
                  onChange={(e) => { setBands([Number(e.target.value)]) }}
                >
                  {Array.from({ length: Math.min(256, maxBands) }, (_, i) => (
                    <option key={i} value={i + 1}>{i + 1}</option>
                  ))}
                </select>
              </label>
            ) : (
              <>
                {([0, 1, 2] as const).map(ch => (
                  <label key={ch} className={css.fieldLabel}>
                    <span>{ch === 0 ? t('redBand') : ch === 1 ? t('greenBand') : t('blueBand')}</span>
                    <select
                      className={css.select}
                      data-testid={`gis-raster-rgb-${ch}`}
                      value={bands[ch] ?? ch + 1}
                      onChange={(e) => { setBands((prev) => {
                        const copy = [...prev]
                        copy[ch] = Number(e.target.value)
                        return copy
                      }) }}
                    >
                      {Array.from({ length: Math.min(256, maxBands) }, (_, i) => (
                        <option key={i} value={i + 1}>{i + 1}</option>
                      ))}
                    </select>
                  </label>
                ))}
              </>
            )}

            <label className={css.fieldLabel}>
              <span>{t('stretchMode')}</span>
              <select
                className={css.select}
                data-testid="gis-raster-stretch-mode"
                value={stretchMode}
                onChange={(e) => { setStretchMode(e.target.value as StretchMode) }}
              >
                <option value="percentile">{t('stretchPercentile')}</option>
                <option value="minmax">{t('stretchMinmax')}</option>
                <option value="histogram">{t('stretchHistogram')}</option>
              </select>
            </label>

            {stretchMode === 'percentile' && (
              <>
                <label className={css.fieldLabel}>
                  <span>{t('stretchLow')}</span>
                  <input
                    type="number"
                    min={0}
                    max={49}
                    step={1}
                    value={stretchLow}
                    data-testid="gis-raster-stretch-low"
                    className={`${css.input} ${css.inputMono}`}
                    style={{ width: 54 }}
                    onChange={(e) => { setStretchLow(Math.max(0, Math.min(49, Number(e.target.value) || 0))) }}
                  />
                </label>
                <label className={css.fieldLabel}>
                  <span>{t('stretchHigh')}</span>
                  <input
                    type="number"
                    min={51}
                    max={100}
                    step={1}
                    value={stretchHigh}
                    data-testid="gis-raster-stretch-high"
                    className={`${css.input} ${css.inputMono}`}
                    style={{ width: 54 }}
                    onChange={(e) => { setStretchHigh(Math.max(51, Math.min(100, Number(e.target.value) || 98))) }}
                  />
                </label>
              </>
            )}

            <label className={css.fieldLabel}>
              <span>{t('noDataMask')}</span>
              <select
                className={css.select}
                data-testid="gis-raster-nodata-mask"
                value={noDataMask}
                onChange={(e) => { setNoDataMask(e.target.value as NoDataMaskMode) }}
              >
                <option value="transparent">{t('maskTransparent')}</option>
                <option value="highlight">{t('maskHighlight')}</option>
              </select>
            </label>
          </div>

          <div className={css.controlRow}>
            <input
              data-testid="gis-overlay-path"
              className={css.input}
              style={{ flex: '1 1 200px' }}
              placeholder={t('addOverlayPlaceholder')}
              value={overlayInput}
              onChange={(e) => { setOverlayInput(e.target.value) }}
              onKeyDown={(e) => { if (e.key === 'Enter') void addOverlay() }}
            />
            <button
              type="button"
              data-testid="gis-overlay-add"
              className={`${css.btn} ${css.btnPrimary}`}
              disabled={overlayLoading || !overlayInput.trim()}
              onClick={() => void addOverlay()}
            >
              {t('compare')}
            </button>
            {compareRaster && (
              <>
                {(['swipe', 'side-by-side'] as CompareMode[]).map(mode => (
                  <button
                    key={mode}
                    type="button"
                    data-testid={`gis-compare-mode-${mode}`}
                    className={`${css.btn} ${compareMode === mode ? css.btnActive : ''}`}
                    onClick={() => { setCompareMode(mode) }}
                  >
                    {mode === 'swipe' ? t('modeSwipe') : t('modeSideBySide')}
                  </button>
                ))}
                <button type="button" className={css.btn} onClick={() => { setCompareRaster(null) }}>{t('removeLayer')}</button>
              </>
            )}
          </div>

          {overlayError && (
            <div className={css.alert} role="alert" data-testid="gis-overlay-error">
              <span>{errorMessage(overlayError, t)} ({overlayError})</span>
            </div>
          )}
          {rasterLoading && <span role="status" className={css.muted}>{t('loading')}</span>}
          {rasterError && (
            <div className={css.alert} role="alert">
              <span>{errorMessage(rasterError, t)} ({rasterError})</span>
            </div>
          )}

          {raster && (
            <>
              {compareRaster && compareMode === 'side-by-side' ? (
                <div className={css.sideBySideGrid} data-testid="gis-raster-side-by-side">
                  <div className={css.sideBySidePanel}>
                    <span className={css.sideBySideLabel}>{metadata.name}</span>
                    <div className={css.rasterStage}>
                      <img data-testid="gis-band-preview" src={raster.image} alt={t('alt')} className={css.rasterImg} />
                    </div>
                  </div>
                  <div className={css.sideBySidePanel}>
                    <span className={css.sideBySideLabel}>{compareRaster.path}</span>
                    <div className={css.rasterStage}>
                      <img data-testid="gis-compare-raster-preview" src={compareRaster.view.image} alt={t('alt')} className={css.rasterImg} />
                    </div>
                  </div>
                </div>
              ) : (
                <div className={css.rasterStage}>
                  <div
                    ref={rasterStageRef}
                    className={css.rasterFit}
                    style={{ aspectRatio: `${raster.sampledWidth} / ${raster.sampledHeight}` }}
                    data-testid="gis-raster-stage"
                    onPointerMove={(e) => {
                      if (!rasterSwipeDragging.current || !rasterStageRef.current) return
                      const rect = rasterStageRef.current.getBoundingClientRect()
                      if (rect.width > 0) setSwipePos(Math.max(5, Math.min(95, Math.round(((e.clientX - rect.left) / rect.width) * 100))))
                    }}
                    onPointerUp={() => { rasterSwipeDragging.current = false }}
                    onPointerCancel={() => { rasterSwipeDragging.current = false }}
                  >
                    <img data-testid="gis-band-preview" src={raster.image} alt={t('alt')} className={css.rasterImg} />
                    {compareRaster && (
                      <>
                        <img
                          data-testid="gis-compare-raster-preview"
                          src={compareRaster.view.image}
                          alt={t('alt')}
                          className={css.rasterOverlayImg}
                          style={{ clipPath: `inset(0 0 0 ${swipePos}%)` }}
                        />
                        <div
                          className={css.swipeDivider}
                          data-testid="gis-swipe-divider"
                          role="slider"
                          tabIndex={0}
                          aria-label={t('swipePosition')}
                          aria-valuemin={5}
                          aria-valuemax={95}
                          aria-valuenow={swipePos}
                          style={{ left: `${swipePos}%` }}
                          onPointerDown={(e) => {
                            e.stopPropagation()
                            rasterSwipeDragging.current = true
                            e.currentTarget.setPointerCapture(e.pointerId)
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'ArrowLeft') setSwipePos(p => Math.max(5, p - 5))
                            if (e.key === 'ArrowRight') setSwipePos(p => Math.min(95, p + 5))
                          }}
                        >
                          <div className={css.swipeHandle}>↔</div>
                        </div>
                      </>
                    )}
                  </div>
                </div>
              )}

              <div className={css.muted} data-testid="gis-raster-stats">
                {raster.sampledWidth} × {raster.sampledHeight} · {raster.dataType} · {t('rasterNoData')} {raster.noData ?? '—'}
                {raster.range && <> · [{raster.range.map(v => Number(v.toPrecision(5))).join(' … ')}]</>}
                {' · '}{t('rasterOverviews')}: {raster.overviews}
              </div>

              {activeHistogram.length > 0 && (
                <div>
                  <div className={css.muted}>{t('histogramTitle')}</div>
                  <svg className={css.histogramSvg} data-testid="gis-raster-histogram" viewBox="0 0 320 42" preserveAspectRatio="none">
                    {activeHistogram.map((count, i) => {
                      const h = Math.max(1, Math.round((count / maxHistBin) * 38))
                      return <rect key={i} x={i * 10 + 1} y={40 - h} width={8} height={h} fill="#0f766e" opacity={0.82} />
                    })}
                  </svg>
                </div>
              )}
            </>
          )}
        </section>
      )}
    </>
  )
}

function isAborted(signal: AbortSignal): boolean { return signal.aborted }
