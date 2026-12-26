/** Comparison reads, layer styling, and compositing order for the dataset workbench. */
import { useCallback, useMemo, useState } from 'react'
import type { DatasetLayer, MapFeature, PreviewWindow, RasterSelection } from '../types.ts'
import type { LayerPalette, MapLayerSpec } from './MapView.tsx'
import { readWithBusyRetry } from './read-preview.ts'
import { nextReqId, type DatasetReadSource, type RasterSettings, type RasterView } from './useDatasetReads.tsx'
import type { CompareMode, PersistedGisViewState } from './view-state.ts'

/** Loaded vector overlay with the identity needed to attach its selected features. */
export interface OverlayLayerState {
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

interface OverlayOptions extends Omit<DatasetReadSource, 'path'>, RasterSettings {
  restored: PersistedGisViewState | null
  reqSeq: { current: number }
  isVector: boolean
  isRaster: boolean
  primaryCrs: string
  primaryCrsKnown: boolean
}

/**
 * Load and style comparison datasets in the primary CRS.
 * @param options - Primary view settings, tab lifetime, and shared request sequence.
 * @returns Comparison controls, loaded overlays, and layer styling actions.
 */
export function useOverlays({
  restored, reqSeq, signal, inspect, sessionId, isVector, isRaster, primaryCrs, primaryCrsKnown,
  stretchMode, stretchLow, stretchHigh, noDataMask,
}: OverlayOptions) {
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
  const [compareRaster, setCompareRaster] = useState<{ path: string; view: RasterView; params: RasterSelection } | null>(null)

  const addOverlay = useCallback(async () => {
    const targetPath = overlayInput.trim()
    if (!targetPath) return
    setOverlayError('')
    setOverlayLoading(true)
    const cancelled = () => signal.aborted
    try {
      const metaRes = await readWithBusyRetry(() => inspect(sessionId, targetPath, { kind: 'metadata' }, signal), signal)
      if (cancelled()) return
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
        }, signal), signal)
        if (cancelled()) return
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
        }, signal), signal)
        if (cancelled()) return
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
      if (!cancelled()) setOverlayLoading(false)
    }
  }, [
    overlayInput, signal, inspect, sessionId, isVector, isRaster, primaryCrsKnown,
    primaryCrs, overlays.length, stretchMode, stretchLow, stretchHigh, noDataMask, compareMode, reqSeq,
  ])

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

  return {
    overlays, primaryVisible, primaryOpacity, primaryPalette, layerOrder, moveLayer, removeOverlay, updateLayerProp,
    overlayInput, setOverlayInput, overlayError, overlayLoading, addOverlay,
    compareMode, setCompareMode, swipePos, setSwipePos, compareRaster, setCompareRaster,
  }
}

type MapLayerState = Pick<ReturnType<typeof useOverlays>, 'primaryVisible' | 'primaryOpacity' | 'primaryPalette' | 'overlays' | 'layerOrder'>

/**
 * Build the Canvas layer list in the user-selected order.
 * @param datasetName - Name of the primary dataset.
 * @param selectedLayer - Active layer metadata.
 * @param viewport - Latest viewport sample and bounds.
 * @param styling - Primary styling, loaded overlays, and saved layer order.
 * @returns Ordered layer specs for the map and legend.
 */
export function useOrderedMapLayers(
  datasetName: string,
  selectedLayer: DatasetLayer,
  viewport: Pick<MapLayerSpec, 'features' | 'bounds'> | null,
  { primaryVisible, primaryOpacity, primaryPalette, overlays, layerOrder }: MapLayerState,
): MapLayerSpec[] {
  return useMemo<MapLayerSpec[]>(() => {
    const primarySpec: MapLayerSpec = {
      id: 'primary',
      label: `${datasetName} / ${selectedLayer.name}`,
      features: viewport?.features ?? [],
      visible: primaryVisible,
      opacity: primaryOpacity,
      palette: primaryPalette,
      bounds: viewport?.bounds ?? selectedLayer.bounds,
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
  }, [datasetName, selectedLayer, viewport, primaryVisible, primaryOpacity, primaryPalette, overlays, layerOrder])
}
