/** Dataset preview entry point and revision-bound workbench state. */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { DatasetLayer, PreviewWindow, SelectionIntent } from '../types.ts'
import { SelectionButton, type AttachSelection } from './AttachSelection.tsx'
import type { GisKey } from './locales.ts'
import { RasterPanel } from './RasterPanel.tsx'
import { SwipePositionCommitContext } from './SwipeDivider.tsx'
import { errorMessage, fmtNum, useDatasetMetadata, useDatasetReads, type DatasetReadSource, type Metadata } from './useDatasetReads.tsx'
import { useFeatureSelection } from './useFeatureSelection.tsx'
import { OverlayControls, useOverlays, type ListWorkspaceDirectory } from './useOverlays.tsx'
import { VectorPanel } from './VectorPanel.tsx'
import { restoreGisViewState, saveGisViewState, type NoDataMaskMode, type StretchMode } from './view-state.ts'
import css from './GisPreview.module.css'

export type { InspectDataset } from './useDatasetReads.tsx'

type DatasetProps = DatasetReadSource & {
  attach: AttachSelection
  listWorkspace?: ListWorkspaceDirectory | undefined
  t: (key: GisKey) => string
}

/**
 * Read dataset metadata and scope workbench state to the dataset and its reported revision.
 * @param props - Dataset address, tab lifetime, localized messages, and preview, workspace and attachment callbacks.
 * @returns Dataset pane with loading, retry, or workbench content.
 */
export function DatasetPane({ sessionId, path, signal, inspect, listWorkspace, attach, t }: DatasetProps) {
  const { metadata, retry } = useDatasetMetadata({ sessionId, path, signal, inspect })

  return (
    <div data-testid="gis-dataset-view" className={css.body}>
      {!metadata && <p role="status" className={css.muted}>{t('loading')}</p>}
      {metadata?.ok && metadata.value.kind === 'metadata' && (
        <DatasetWorkbench
          key={JSON.stringify([sessionId, path, metadata.value.revision])}
          sessionId={sessionId}
          path={path}
          signal={signal}
          attach={attach}
          inspect={inspect}
          listWorkspace={listWorkspace}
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
  listWorkspace,
  attach,
  t,
}: DatasetProps & { metadata: Metadata; refresh: () => void }) {
  const restored = useMemo(
    () => restoreGisViewState(sessionId, path, metadata.revision),
    [sessionId, path, metadata.revision],
  )
  const reqSeq = useRef(0)

  const [layer, setLayer] = useState(() => {
    const candidate = restored?.layer ?? 0
    return candidate < metadata.layers.length ? candidate : 0
  })
  const [offset, setOffset] = useState(() => restored?.offset ?? 0)
  const [windowBounds, setWindowBounds] = useState<PreviewWindow | null>(() => restored?.window ?? null)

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
  const [committedSwipePos, commitSwipePosition] = useState(() => restored?.swipePos ?? 50)
  const [rasterSelectionCleared, setRasterSelectionCleared] = useState(false)
  const [readAttempt, setReadAttempt] = useState(0)
  const retryRead = () => { setReadAttempt(attempt => attempt + 1) }
  // A new reader identity restarts the primary reads through their existing cancellation path.
  const readPrimary = useMemo<DatasetReadSource['inspect']>(() => async (...args) => {
    const result = await inspect(...args)
    if (!result.ok && (result.code === 'STALE' || result.code === 'CANCELLED') && !args[3].aborted) {
      return { ok: false, code: args[2].kind === 'vector-attributes' ? 'stalePage' : 'viewInterrupted' }
    }
    return result
  }, [inspect, readAttempt])

  const selectedLayer = metadata.layers[layer]
  const isRaster = Boolean(metadata.raster)
  const isVector = !isRaster && Boolean(selectedLayer)
  const primaryCrs = isRaster ? (metadata.raster?.crs ?? '') : (selectedLayer?.crs ?? '')
  const primaryCrsKnown = isRaster ? Boolean(metadata.raster?.crsKnown) : Boolean(selectedLayer?.crsKnown)

  const reads = useDatasetReads({
    sessionId, path, signal, inspect: readPrimary, reqSeq, refresh, revision: metadata.revision,
    isVector, isRaster, layer, offset, windowBounds, bands, stretchMode, stretchLow, stretchHigh, noDataMask,
  })
  const { attributes, raster, rasterLoading, rasterError, resetVectorReads } = reads
  const primary = metadata.raster ?? selectedLayer
  const comparable = primaryCrsKnown && Boolean(primary?.comparable && primary.units)
  const comparison = useOverlays({
    restored, reqSeq, sessionId, signal, inspect, isVector, isRaster, primaryCrs, comparable, raster,
    stretchMode, stretchLow, stretchHigh, noDataMask,
  })
  const { overlays, overlayInput, compareMode, swipePos, compareRaster } = comparison
  const selection = useFeatureSelection({
    sessionId, path, signal, inspect, isVector, layer, overlays, reqSeq, t,
    revision: metadata.revision, sha256: metadata.sha256,
  })
  const { vectorIntent, selectedOverlay, clearVectorSelection } = selection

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
      swipePos: committedSwipePos,
    })
  }, [
    sessionId, path, metadata.revision, layer, offset, windowBounds, bands,
    stretchMode, stretchLow, stretchHigh, noDataMask, overlayInput, compareMode, committedSwipePos,
  ])

  const totalRows = attributes?.totalRows ?? selectedLayer?.featureCount ?? null
  const intent: SelectionIntent | undefined = vectorIntent ?? (
    isRaster && raster?.coverage === 'valid' && !rasterLoading && !rasterError
      && raster.bands.length === bands.length && raster.bands.every((band, index) => band === bands[index])
      ? {
        kind: 'raster',
        left: {
          path, sha256: metadata.sha256, bands: raster.bands, window: windowBounds, noDataMask,
          stretch: stretchMode === 'percentile' ? { mode: stretchMode, low: stretchLow, high: stretchHigh } : { mode: stretchMode },
        },
        ...(compareRaster ? { right: compareRaster.params } : {}),
        mode: compareRaster ? (compareMode === 'side-by-side' ? 'side-by-side' : 'swipe') : 'single',
        position: swipePos,
      }
      : undefined
  )
  const attachmentLayer = vectorIntent ? metadata.layers[vectorIntent.layer] : undefined
  const describeBands = (selected: number[]) =>
    t(selected.length === 1 ? 'selectionBand' : 'selectionBands').replace('{bands}', selected.join(', '))

  const changeLayer = (nextLayer: number) => {
    comparison.resetOverlays()
    clearVectorSelection()
    resetVectorReads()
    setLayer(nextLayer)
    setOffset(0)
    setWindowBounds(null)
  }

  const overlayControls = <OverlayControls
    {...{ sessionId, signal, listWorkspace, t }}
    primaryPath={path}
    kind={isRaster ? 'raster' : 'vector'}
    input={overlayInput}
    loading={comparison.overlayLoading}
    disabled={!comparison.canCompare}
    onInput={comparison.setOverlayInput}
    onAdd={comparison.addOverlay}
  />

  return (
    <SwipePositionCommitContext.Provider value={commitSwipePosition}>
      {intent && (intent.kind === 'raster' && rasterSelectionCleared
        ? <button type="button" className={css.btn} onClick={() => { setRasterSelectionCleared(false) }}>
          {t('selectionCurrentRaster')}
        </button>
        : <SelectionButton key={JSON.stringify([sessionId, intent])} {...{ sessionId, intent, attach, signal, t }}
          details={intent.kind === 'vector'
            ? { layer: selectedOverlay?.label ?? attachmentLayer?.name,
              crs: selectedOverlay?.sourceCrs ?? (attachmentLayer?.crsKnown ? attachmentLayer.crs : undefined) }
            : { bounds: raster?.bounds, crs: raster?.crs }}
          onReselect={() => {
            if (intent.kind === 'raster') {
              setRasterSelectionCleared(true)
              return
            }
            clearVectorSelection()
          }}
          label={intent.kind === 'vector'
            ? (selectedOverlay?.label ?? metadata.name + ' / ' + (attachmentLayer?.name ?? String(intent.layer)))
              + ' · ' + t(intent.fids.length === 1 ? 'selectionOneFeature' : 'selectionFeatures')
              .replace('{count}', String(intent.fids.length))
            : `${metadata.name} / ${describeBands(intent.left.bands)} / ${intent.left.stretch.mode}`
              + (intent.right ? ` ↔ ${intent.right.path} / ${describeBands(intent.right.bands)}` : '')} />)}
      {intent?.kind === 'vector' && <button type="button" className={css.btn} onClick={clearVectorSelection}>
        {t('selectionReselect')}
      </button>}
      <DatasetHeader {...{ metadata, isVector, isRaster, selectedLayer, primaryCrs, primaryCrsKnown, totalRows, t }}
        restored={Boolean(restored)}
      />
      {isVector && selectedLayer && (
        <VectorPanel
          datasetName={metadata.name}
          layers={metadata.layers}
          onLayerChange={changeLayer}
          wholeLayer={windowBounds === null}
          onRetry={retryRead}
          comparable={comparable}
          overlayControls={overlayControls}
          {...{ selectedLayer, layer, offset, setOffset, setWindowBounds, totalRows, reads, selection, comparison, t }}
        />
      )}
      {isRaster && metadata.raster && (
        <RasterPanel datasetName={metadata.name} overlayControls={overlayControls} source={metadata.raster}
          onRetry={retryRead} {...{
            maxBands, bands, setBands, stretchMode, setStretchMode, stretchLow, setStretchLow,
            stretchHigh, setStretchHigh, noDataMask, setNoDataMask, reads, comparison, t,
          }} />
      )}
    </SwipePositionCommitContext.Provider>
  )
}

function DatasetHeader({
  metadata, isVector, isRaster, selectedLayer, primaryCrs, primaryCrsKnown, totalRows, restored, t,
}: {
  metadata: Metadata
  isVector: boolean
  isRaster: boolean
  selectedLayer: DatasetLayer | undefined
  primaryCrs: string
  primaryCrsKnown: boolean
  totalRows: number | null
  restored: boolean
  t: (key: GisKey) => string
}) {
  const verifiedScience = metadata.scienceStatus === 'VERIFIED' && metadata.source.verified
  return (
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
                  {fmtNum(selectedLayer.bounds.west, 8)}…{fmtNum(selectedLayer.bounds.east, 8)}
                  {' · '}{t('axisY')}{' '}
                  {fmtNum(selectedLayer.bounds.south, 8)}…{fmtNum(selectedLayer.bounds.north, 8)}
                  {selectedLayer.units?.kind === 'projected' && <> {selectedLayer.units.linearUnit}</>}
                  {selectedLayer.units?.kind === 'geographic' && '°'}
                </>
              )}
            </>
          )}
          {isRaster && metadata.raster && (
            <>
              {metadata.raster.width} × {metadata.raster.height} · {metadata.raster.bands} {t('band')} · {metadata.raster.dataType}
              {metadata.raster.resolution && <> · {metadata.raster.resolution.map(v => Number(v.toPrecision(5))).join(' × ')}
                {metadata.raster.units?.kind === 'projected' && <> {metadata.raster.units.linearUnit}</>}
                {metadata.raster.units?.kind === 'geographic' && '°'}
              </>}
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
  )
}
