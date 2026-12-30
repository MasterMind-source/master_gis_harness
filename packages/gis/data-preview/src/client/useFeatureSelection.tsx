/** Exact feature lookup, highlighting, and selection identity for the vector workbench. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { maxSelectionFeatures } from '../click-back.ts'
import type { MapFeature, PreviewWindow, SelectionIntent } from '../types.ts'
import type { GisKey } from './locales.ts'
import { readWithBusyRetry } from './read-preview.ts'
import { errorMessage, nextReqId, type DatasetReadSource } from './useDatasetReads.tsx'
import type { OverlayLayerState } from './useOverlays.tsx'

function addFid(fids: string[], fid: string): string[] {
  return fids.length < maxSelectionFeatures && !fids.includes(fid) ? [...fids, fid] : fids
}

function toggleFid(fids: string[], fid: string): string[] {
  return fids.includes(fid) ? fids.filter(value => value !== fid) : addFid(fids, fid)
}

interface FeatureSelectionOptions extends DatasetReadSource {
  isVector: boolean
  revision: string
  sha256: string
  layer: number
  overlays: OverlayLayerState[]
  reqSeq: { current: number }
  t: (key: GisKey) => string
}

/**
 * Track selection and FID focus within one layer and cancel exact FID lookups when superseded.
 * @param options - Active layer, loaded overlays, and dataset reader.
 * @returns Map and table selection state, actions, and attachable vector intent.
 */
export function useFeatureSelection({
  isVector, sessionId, path, signal, inspect, revision, sha256, layer, overlays, reqSeq, t,
}: FeatureSelectionOptions) {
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
        revision: revision,
        layer,
        fid,
        requestId,
      }, owned),
      owned,
    )
    if (owned.aborted) return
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
  }, [isVector, sessionId, path, revision, layer, signal, inspect, selectedOverlay, t, reqSeq])

  const clearVectorSelection = () => {
    fidAbortRef.current?.abort()
    setSelectedOverlay(null)
    setSelectedFids([])
    setSelectedFid(null)
    setHighlightedFeature(null)
    setHighlightedBounds(null)
    setFocusBounds(null)
    setFidNotice('')
  }


  const selectMapFeature = (feature: MapFeature | null) => {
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
  }

  const toggleTableFid = (fid: string, active: boolean) => {
    fidAbortRef.current?.abort()
    if (selectedOverlay) clearVectorSelection()
    setSelectedFids(fids => toggleFid(selectedOverlay ? [] : fids, fid))
    if (active && selectedFid === fid) {
      setSelectedFid(null)
      setHighlightedFeature(null)
      setHighlightedBounds(null)
    }
  }

  const vectorIntent: Extract<SelectionIntent, { kind: 'vector' }> | undefined = isVector && selectedFids.length > 0
    && (!selectedOverlay || overlays.some(item => item.features === selectedOverlay.features))
    ? { kind: 'vector', path: selectedOverlay?.path ?? path, sha256: selectedOverlay?.sha256 ?? sha256,
      layer: selectedOverlay ? 0 : layer, fids: selectedFids, revision: selectedOverlay?.revision ?? revision }
    : undefined

  return {
    vectorIntent, selectedOverlay, selectedFids, selectedFid, highlightedFeature, highlightedBounds,
    focusBounds, focusNonce, fidNotice, locateFid, clearVectorSelection, selectMapFeature, toggleTableFid,
  }
}
