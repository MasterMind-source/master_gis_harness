/** Comparison reads, layer styling, and compositing order for the dataset workbench. */
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { WorkspaceDirectoryListing } from '@deepseek-ai/dsh-api-workspace-files/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { DatasetLayer, MapFeature, MapUnits, PreviewWindow, RasterSelection } from '../types.ts'
import type { GisKey } from './locales.ts'
import type { LayerPalette, MapLayerSpec } from './MapView.tsx'
import { readWithBusyRetry } from './read-preview.ts'
import { nextReqId, type DatasetReadSource, type RasterSettings, type RasterView } from './useDatasetReads.tsx'
import type { CompareMode, PersistedGisViewState } from './view-state.ts'
import css from './GisPreview.module.css'

/**
 * List the direct children of a directory in a Session's workspace.
 * @param sessionId - Session that owns the workspace.
 * @param path - Workspace-relative directory, or "." for the workspace root.
 * @param signal - Lifetime of this listing request.
 * @returns The directory listing, or null when it cannot be read.
 */
export type ListWorkspaceDirectory = (
  sessionId: SessionId, path: string, signal: AbortSignal,
) => Promise<WorkspaceDirectoryListing | null>

type OverlayKind = 'vector' | 'raster'

/**
 * Build picker entries from a direct directory listing in the Host's order.
 * @param listing - Directory and child names reported by the Host.
 * @param kind - Type of dataset being compared.
 * @param primaryPath - Workspace path already open in the preview.
 * @returns Navigable directories and supported files with workspace-relative paths.
 */
export function overlayChoices(listing: WorkspaceDirectoryListing, kind: OverlayKind, primaryPath: string) {
  const format = kind === 'raster' ? /\.tiff?$/iu : /\.(?:gpkg|geojson|fgb)$/iu
  const primary = primaryPath.replace(/^\.\//u, '')
  return listing.entries.flatMap(({ name, type }) => {
    const path = listing.path ? `${listing.path}/${name}` : name
    if (type === 'directory') return [{ path, name, directory: true }]
    if (type === 'file' && path !== primary && format.test(name)) return [{ path, name, directory: false }]
    return []
  })
}

interface OverlayPickerProps {
  sessionId: SessionId
  signal: AbortSignal
  primaryPath: string
  kind: OverlayKind
  listWorkspace: ListWorkspaceDirectory
  choose: (path: string) => void
  t: (key: GisKey) => string
}

function WorkspaceOverlayPicker({ sessionId, signal, primaryPath, kind, listWorkspace, choose, t }: OverlayPickerProps) {
  const [directory, setDirectory] = useState('')
  const [listing, setListing] = useState<WorkspaceDirectoryListing | null>()
  useEffect(() => {
    const controller = new AbortController()
    const owned = AbortSignal.any([signal, controller.signal])
    async function load() {
      try {
        owned.throwIfAborted()
        const result = await listWorkspace(sessionId, directory || '.', owned)
        if (!owned.aborted) setListing(result)
      } catch (_error) {
        if (!owned.aborted) setListing(null)
      }
    }
    void load()
    return () => { controller.abort() }
  }, [sessionId, signal, directory, listWorkspace])

  const navigate = (path: string) => {
    setListing(undefined)
    setDirectory(path)
  }
  const choices = listing ? overlayChoices(listing, kind, primaryPath) : []
  return (
    <div className={css.controlRow} style={{ flexBasis: '100%', minWidth: 0 }}>
      {directory && <button type="button" className={css.btn} onClick={() => {
        navigate(directory.slice(0, Math.max(0, directory.lastIndexOf('/'))))
      }}>{t('overlayParentDirectory')}</button>}
      {directory && <span className={css.muted}>{directory}</span>}
      {listing === undefined && <span role="status" className={css.muted}>{t('loading')}</span>}
      {listing === null && <span role="alert" className={css.muted}>{t('overlayListFailed')}</span>}
      {listing && (choices.length > 0 ? (
        <select
          aria-label={t('overlayWorkspaceEntry')}
          className={css.select}
          style={{ maxWidth: '100%' }}
          data-testid="gis-overlay-workspace-entry"
          value=""
          onChange={(event) => {
            const entry = choices.find(item => item.path === event.target.value)
            if (!entry) return
            if (entry.directory) navigate(entry.path)
            else choose(entry.path)
          }}
        >
          <option value="" disabled>{t('overlayWorkspaceEntry')}</option>
          {choices.map(({ path, name, directory }) => <option key={path} value={path}>{directory ? `${name}/` : name}</option>)}
        </select>
      ) : <span className={css.muted}>{t('overlayListEmpty')}</span>)}
      {listing?.truncated && <span className={css.muted}>{t('overlayListTruncated')}</span>}
    </div>
  )
}

interface OverlayControlsProps extends Omit<OverlayPickerProps, 'choose' | 'listWorkspace'> {
  listWorkspace: ListWorkspaceDirectory | undefined
  input: string
  loading: boolean
  disabled: boolean
  onInput: (path: string) => void
  onAdd: () => Promise<void>
}

/**
 * Render the comparison path entry and, when available, the workspace picker.
 * @param props - Path controls, workspace reader, and localized copy.
 * @returns Comparison controls for the vector and raster panels.
 */
export function OverlayControls({ listWorkspace, input, loading, disabled, onInput, onAdd, ...picker }: OverlayControlsProps) {
  const [browsing, setBrowsing] = useState(false)
  const browseButton = useRef<HTMLButtonElement>(null)
  const { t } = picker
  const canAdd = !disabled && !loading && input.trim().length > 0
  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
    event.preventDefault()
    if (canAdd) void onAdd()
  }
  return (
    <>
      <input
        data-testid="gis-overlay-path"
        className={css.input}
        style={{ flex: '1 1 200px', minWidth: 0 }}
        placeholder={t('addOverlayPlaceholder')}
        value={input}
        onChange={(event) => { onInput(event.target.value) }}
        onKeyDown={handleKeyDown}
      />
      <button
        type="button"
        data-testid="gis-overlay-add"
        className={`${css.btn} ${css.btnPrimary}`}
        disabled={!canAdd}
        onClick={() => void onAdd()}
      >
        {t('compare')}
      </button>
      {listWorkspace && <button ref={browseButton} type="button" className={css.btn} aria-expanded={browsing}
        onClick={() => { setBrowsing(current => !current) }}>{t('overlayBrowseWorkspace')}</button>}
      {listWorkspace && browsing && (
        <WorkspaceOverlayPicker {...picker} listWorkspace={listWorkspace} choose={(path) => {
          onInput(path)
          setBrowsing(false)
          browseButton.current?.focus()
        }} />
      )}
    </>
  )
}

/** Loaded vector overlay with source metadata for attachments and geometry in the display CRS. */
export interface OverlayLayerState {
  id: string
  path: string
  label: string
  revision: string
  sha256: string
  sourceCrs: string
  sourceUnits: MapUnits
  displayCrs: string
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
  comparable: boolean
  raster: RasterView | null
}

/**
 * Load and style comparison datasets in the primary CRS.
 * @param options - Primary view settings, tab lifetime, and shared request sequence.
 * @returns Comparison controls, loaded overlays, and layer styling actions.
 */
export function useOverlays({
  restored, reqSeq, signal, inspect, sessionId, isVector, isRaster, primaryCrs, comparable, raster,
  stretchMode, stretchLow, stretchHigh, noDataMask,
}: OverlayOptions) {
  const [primaryVisible, setPrimaryVisible] = useState(true)
  const [primaryOpacity, setPrimaryOpacity] = useState(0.9)
  const [primaryPalette, setPrimaryPalette] = useState<LayerPalette>('teal')
  const [overlays, setOverlays] = useState<OverlayLayerState[]>([])
  const [layerOrder, setLayerOrder] = useState<string[]>(['primary'])
  const [overlayInput, updateOverlayInput] = useState(() => restored?.comparePath ?? '')
  const [overlayError, setOverlayError] = useState('')
  const [overlayLoading, setOverlayLoading] = useState(false)
  const overlayRequest = useRef<AbortController | null>(null)
  const [compareMode, setCompareMode] = useState<CompareMode>(() => restored?.compareMode ?? 'overlay')
  const [swipePos, setSwipePos] = useState(() => restored?.swipePos ?? 50)
  const [compareRaster, setCompareRaster] = useState<{ path: string; view: RasterView; params: RasterSelection } | null>(null)

  const canCompare = comparable && (isVector || Boolean(isRaster && raster?.bounds && raster.crs === primaryCrs
    && raster.coverage === 'valid'))

  const cancelOverlay = useCallback(() => {
    const pending = overlayRequest.current
    overlayRequest.current = null
    pending?.abort()
    setOverlayLoading(false)
    setOverlayError('')
  }, [])
  const resetOverlays = () => {
    cancelOverlay()
    setOverlays([])
    setLayerOrder(['primary'])
    setCompareRaster(null)
  }
  useEffect(() => {
    cancelOverlay()
    setCompareRaster(null)
    return () => {
      const pending = overlayRequest.current
      overlayRequest.current = null
      pending?.abort()
    }
  }, [cancelOverlay, sessionId, signal, inspect, isVector, isRaster, primaryCrs, comparable, raster,
    stretchMode, stretchLow, stretchHigh, noDataMask])

  const setOverlayInput = (path: string) => {
    if (path === overlayInput) return
    cancelOverlay()
    updateOverlayInput(path)
  }

  const addOverlay = useCallback(async () => {
    const targetPath = overlayInput.trim()
    if (!canCompare || !targetPath || signal.aborted || overlayRequest.current) return
    // The controller also identifies the generation allowed to publish a result.
    const request = new AbortController()
    overlayRequest.current = request
    const owned = AbortSignal.any([signal, request.signal])
    const cancelled = () => owned.aborted || overlayRequest.current !== request
    const finish = () => {
      if (overlayRequest.current !== request) return
      overlayRequest.current = null
      setOverlayLoading(false)
    }
    owned.addEventListener('abort', finish, { once: true })
    setOverlayError('')
    setOverlayLoading(true)
    try {
      const metaRes = await readWithBusyRetry(() => inspect(sessionId, targetPath, { kind: 'metadata' }, owned), owned)
      if (cancelled()) return
      if (!metaRes.ok || metaRes.value.kind !== 'metadata') {
        setOverlayError(metaRes.ok ? 'READ_FAILED' : metaRes.code)
        return
      }
      const otherMeta = metaRes.value
      if (isVector) {
        const otherLayer = otherMeta.layers[0]
        if (!otherLayer) { setOverlayError('FORMAT'); return }
        if (!otherLayer.crsKnown || !otherLayer.comparable || !otherLayer.units) {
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
        if (cancelled()) return
        if (!vpRes.ok || vpRes.value.kind !== 'vector-viewport') {
          setOverlayError(vpRes.ok ? 'READ_FAILED' : vpRes.code)
          return
        }
        if (vpRes.value.crs !== primaryCrs) { setOverlayError('CRS_MISMATCH'); return }
        const id = `overlay:${targetPath}`
        const nextOverlay: OverlayLayerState = {
          id,
          path: targetPath,
          sha256: otherMeta.sha256,
          label: `${otherMeta.name} / ${otherLayer.name}`,
          revision: otherMeta.revision,
          sourceCrs: otherLayer.crs,
          sourceUnits: otherLayer.units,
          displayCrs: vpRes.value.crs,
          visible: true,
          opacity: 0.85,
          palette: overlays.length % 2 === 0 ? 'coral' : 'categorical',
          features: vpRes.value.features,
          bounds: vpRes.value.bounds,
        }
        setOverlays(prev => [...prev.filter(item => item.id !== id), nextOverlay])
        setLayerOrder(prev => prev.includes(id) ? prev : [...prev, id])
      } else if (isRaster && raster?.bounds) {
        if (!otherMeta.raster) { setOverlayError('FORMAT'); return }
        if (!otherMeta.raster.crsKnown || !otherMeta.raster.comparable || !otherMeta.raster.units) {
          setOverlayError('UNKNOWN_CRS')
          return
        }
        const rstRes = await readWithBusyRetry(() => inspect(sessionId, targetPath, {
          kind: 'raster',
          revision: otherMeta.revision,
          bands: [1],
          band: 1,
          targetCrs: primaryCrs,
          window: raster.bounds,
          targetGrid: { width: raster.sampledWidth, height: raster.sampledHeight, validMask: raster.validMask },
          stretch: stretchMode === 'percentile'
            ? { mode: 'percentile', low: stretchLow, high: stretchHigh }
            : { mode: stretchMode },
          noDataMask,
          requestId: nextReqId(reqSeq, 'orst'),
        }, owned), owned)
        if (cancelled()) return
        if (!rstRes.ok || rstRes.value.kind !== 'raster') {
          setOverlayError(rstRes.ok ? 'READ_FAILED' : rstRes.code)
          return
        }
        if (rstRes.value.crs !== primaryCrs) { setOverlayError('CRS_MISMATCH'); return }
        if (rstRes.value.coverage !== 'valid') {
          setOverlayError(rstRes.value.coverage === 'no-overlap' ? 'NO_OVERLAP' : 'NO_VALID_DATA')
          return
        }
        setCompareRaster({ path: targetPath, view: rstRes.value, params: {
          path: targetPath, sha256: otherMeta.sha256, bands: rstRes.value.bands, window: raster.bounds, noDataMask,
          stretch: stretchMode === 'percentile' ? { mode: stretchMode, low: stretchLow, high: stretchHigh } : { mode: stretchMode },
        } })
        setCompareMode(mode => mode === 'overlay' ? 'swipe' : mode)
      }
    } finally {
      owned.removeEventListener('abort', finish)
      finish()
    }
  }, [
    overlayInput, signal, inspect, sessionId, isVector, isRaster, canCompare, raster,
    primaryCrs, overlays.length, stretchMode, stretchLow, stretchHigh, noDataMask, reqSeq,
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
    overlayInput, setOverlayInput, overlayLoading, addOverlay, resetOverlays, canCompare,
    overlayError: !comparable ? 'UNKNOWN_CRS' : isRaster && raster && (!raster.bounds || raster.crs !== primaryCrs)
      ? 'CRS_MISMATCH' : overlayError,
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
      units: selectedLayer.units,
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
