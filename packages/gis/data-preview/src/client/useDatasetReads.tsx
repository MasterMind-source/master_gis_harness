/** Metadata and independent vector viewport, attribute page, and raster preview reads. */
import { useCallback, useEffect, useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  DatasetPreview,
  DatasetPreviewRequest,
  DatasetPreviewResult,
  PreviewWindow,
  RasterRequest,
} from '../types.ts'
import { zh, type GisKey } from './locales.ts'
import { readWithBusyRetry } from './read-preview.ts'
import type { PersistedGisViewState } from './view-state.ts'

/**
 * Read a bounded preview of a dataset in the given Session.
 * @param sessionId - Session that owns the dataset.
 * @param path - Workspace path of the dataset.
 * @param request - Preview kind and read options.
 * @param signal - Lifetime of the request.
 * @returns Preview data or a read failure code.
 */
export type InspectDataset = (
  sessionId: SessionId,
  path: string,
  request: DatasetPreviewRequest,
  signal: AbortSignal,
) => Promise<DatasetPreviewResult>

/** Metadata for the current dataset revision. */
export type Metadata = Extract<DatasetPreview, { kind: 'metadata' }>
type VectorViewport = Extract<DatasetPreview, { kind: 'vector-viewport' }>
type VectorAttributes = Extract<DatasetPreview, { kind: 'vector-attributes' }>
/** Raster image and sample statistics returned by a preview read. */
export type RasterView = Extract<DatasetPreview, { kind: 'raster' }>

/** Dataset address, read callback, and lifetime of the calling tab. */
export interface DatasetReadSource {
  sessionId: SessionId
  path: string
  signal: AbortSignal
  inspect: InspectDataset
}

/** Primary raster settings also used when reading a comparison raster. */
export type RasterSettings = Pick<PersistedGisViewState, 'stretchMode' | 'stretchLow' | 'stretchHigh' | 'noDataMask'>

/** Number of rows requested for each attribute page. */
export const pageSize = 25

/**
 * Format a number for the dataset summary or attribute page.
 * @param value - Number to display.
 * @param digits - Maximum number of fractional digits.
 * @returns Number with US grouping and decimal separators.
 */
export function fmtNum(value: number, digits = 0): string {
  return value.toLocaleString('en-US', { maximumFractionDigits: digits })
}

/**
 * Resolve a read failure to its localized preview message.
 * @param code - Dataset read failure code.
 * @param t - Dataset locale lookup.
 * @returns Specific message when available, or the general read failure.
 */
export function errorMessage(code: string, t: (key: GisKey) => string): string {
  if (code === 'NO_OVERLAP') return t('emptyView')
  if (code === 'TOO_LARGE') return t('datasetCap')
  return t(Object.hasOwn(zh, code) ? code as GisKey : 'READ_FAILED')
}

/**
 * Allocate an ID from the workbench counter shared by primary, comparison, and FID reads.
 * @param counter - Sequence retained for the lifetime of the workbench.
 * @param prefix - Read kind prefix included in the ID.
 * @returns The prefixed ID for the allocated sequence number.
 */
export function nextReqId(counter: { current: number }, prefix: string): string {
  counter.current += 1
  return `${prefix}-${counter.current}`
}

/**
 * Read metadata for the active dataset, discarding results after the read is cancelled.
 * @param source - Dataset reader and tab lifetime.
 * @returns Metadata read result and retry action.
 */
export function useDatasetMetadata({ sessionId, path, signal, inspect }: DatasetReadSource) {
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

  return { metadata, retry }
}

interface DatasetReadsOptions extends DatasetReadSource, RasterSettings {
  revision: string
  reqSeq: { current: number }
  refresh: () => void
  isVector: boolean
  isRaster: boolean
  layer: number
  offset: number
  windowBounds: PreviewWindow | null
  bands: number[]
}

/**
 * Keep separate cancellable reads for the active dataset views and refresh metadata on CHANGED.
 * @param options - Active view settings and the workbench request sequence.
 * @returns Latest results, loading and error states, and a reset action for vector layer changes.
 */
export function useDatasetReads({
  sessionId, path, signal, inspect, revision, reqSeq, refresh,
  isVector, isRaster, layer, offset, windowBounds, bands, stretchMode, stretchLow, stretchHigh, noDataMask,
}: DatasetReadsOptions) {
  const [viewport, setViewport] = useState<VectorViewport | null>(null)
  const [viewportLoading, setViewportLoading] = useState(false)
  const [viewportError, setViewportError] = useState('')

  const [page, setPage] = useState<{ layer: number; offset: number; value: VectorAttributes } | null>(null)
  const attributes = page?.layer === layer && page.offset === offset ? page.value : null
  const [attributesLoading, setAttributesLoading] = useState(false)
  const [attributesError, setAttributesError] = useState('')

  const [raster, setRaster] = useState<RasterView | null>(null)
  const [rasterLoading, setRasterLoading] = useState(false)
  const [rasterError, setRasterError] = useState('')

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
        revision: revision,
        layer,
        window: windowBounds,
        requestId,
      }, owned),
      owned,
    ).then((result) => {
      if (owned.aborted) return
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
  }, [isVector, sessionId, path, revision, layer, windowBounds, signal, inspect, refresh, reqSeq])

  useEffect(() => {
    if (!isVector) return
    const controller = new AbortController()
    const owned = AbortSignal.any([controller.signal, signal])
    const requestId = nextReqId(reqSeq, 'attr')
    setPage(null)
    setAttributesLoading(true)
    setAttributesError('')
    void readWithBusyRetry(
      () => inspect(sessionId, path, {
        kind: 'vector-attributes',
        revision: revision,
        layer,
        offset,
        limit: pageSize,
        requestId,
      }, owned),
      owned,
    ).then((result) => {
      if (owned.aborted) return
      setAttributesLoading(false)
      if (!result.ok) {
        if (result.code === 'STALE' || result.code === 'CANCELLED') return
        if (result.code === 'CHANGED') { refresh(); return }
        setAttributesError(result.code)
        return
      }
      if (result.value.kind === 'vector-attributes') setPage({ layer, offset, value: result.value })
    })
    return () => { controller.abort() }
  }, [isVector, sessionId, path, revision, layer, offset, signal, inspect, refresh, reqSeq])

  useEffect(() => {
    if (!isRaster) return
    const controller = new AbortController()
    const owned = AbortSignal.any([controller.signal, signal])
    const requestId = nextReqId(reqSeq, 'rst')
    setRaster(null)
    setRasterLoading(true)
    setRasterError('')
    const request: RasterRequest = {
      kind: 'raster',
      revision: revision,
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
      if (owned.aborted) return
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
    isRaster, sessionId, path, revision, bands, windowBounds,
    stretchMode, stretchLow, stretchHigh, noDataMask, signal, inspect, refresh, reqSeq,
  ])

  const resetVectorReads = () => {
    setPage(null)
    setViewport(null)
  }

  return {
    viewport, viewportLoading, viewportError,
    attributes, attributesLoading, attributesError,
    raster, rasterLoading, rasterError,
    resetVectorReads,
  }
}
