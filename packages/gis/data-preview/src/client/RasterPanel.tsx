/** Raster studio controls, comparison views, and sample statistics. */
import { useId, useMemo, useState, type Dispatch, type PointerEvent, type ReactNode, type SetStateAction } from 'react'
import type { DatasetPreview, MapUnits } from '../types.ts'
import type { GisKey } from './locales.ts'
import { SwipeDivider } from './SwipeDivider.tsx'
import { errorMessage, fmtNum, type RasterSettings, type RasterView, type useDatasetReads } from './useDatasetReads.tsx'
import type { useOverlays } from './useOverlays.tsx'
import type { CompareMode, NoDataMaskMode, StretchMode } from './view-state.ts'
import css from './GisPreview.module.css'

interface RasterPanelProps extends RasterSettings {
  datasetName: string
  source: NonNullable<Extract<DatasetPreview, { kind: 'metadata' }>['raster']>
  onRetry: () => void
  maxBands: number
  bands: number[]
  setBands: Dispatch<SetStateAction<number[]>>
  setStretchMode: (mode: StretchMode) => void
  setStretchLow: (low: number) => void
  setStretchHigh: (high: number) => void
  setNoDataMask: (mode: NoDataMaskMode) => void
  overlayControls: ReactNode
  reads: Pick<ReturnType<typeof useDatasetReads>, 'raster' | 'rasterLoading' | 'rasterError'>
  comparison: Pick<ReturnType<typeof useOverlays>,
    'overlayError' | 'addOverlay' | 'canCompare'
    | 'compareRaster' | 'setCompareRaster' | 'compareMode' | 'setCompareMode' | 'swipePos' | 'setSwipePos'>
  t: (key: GisKey) => string
}

const rgbLabels = ['redBand', 'greenBand', 'blueBand'] as const

function RasterImage({ view, units, testId, className, clip, t }: {
  view: RasterView
  units: MapUnits | null
  testId: string
  className: string | undefined
  clip?: string | undefined
  t: RasterPanelProps['t']
}) {
  const [cursor, setCursor] = useState<string | null>(null)
  const track = (event: PointerEvent<HTMLImageElement>) => {
    if (!view.bounds || !units || event.pointerType === 'touch') return
    const { left, top, width, height } = event.currentTarget.getBoundingClientRect()
    const scale = Math.min(width / view.sampledWidth, height / view.sampledHeight)
    const imageWidth = scale * view.sampledWidth
    const imageHeight = scale * view.sampledHeight
    const x = (event.clientX - left - (width - imageWidth) / 2) / imageWidth
    const y = (event.clientY - top - (height - imageHeight) / 2) / imageHeight
    if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) {
      setCursor(null)
      return
    }
    const { west, east, south, north } = view.bounds
    const unit = units.kind === 'geographic' ? '°' : ` ${units.linearUnit}`
    const coords = t(units.kind === 'geographic' ? 'geoCoordinates' : 'projectedCoordinates')
      .replace('{x}', fmtNum(west + x * (east - west), 8) + (units.kind === 'geographic' ? unit : ''))
      .replace('{y}', fmtNum(north - y * (north - south), 8) + (units.kind === 'geographic' ? unit : ''))
      .replace('{unit}', unit)
    setCursor(coords)
  }
  return <>
    <img data-testid={testId} src={view.image} alt={t('alt')} className={className}
      style={clip ? { clipPath: clip } : undefined} onPointerMove={track} onPointerLeave={() => { setCursor(null) }} />
    {cursor && <div className={css.mapHudBottomLeft} data-testid="gis-raster-cursor">{cursor}</div>}
  </>
}

function RasterHistogram({ raster, t }: { raster: RasterView; t: RasterPanelProps['t'] }) {
  const [channel, setChannel] = useState(0)
  const labelId = useId()
  const active = raster.bandStats[channel]
  if (!active) return null
  const peak = Math.max(1, ...active.counts)
  const className = raster.bands.length === 3 ? t(rgbLabels[channel] ?? 'band') : t('band')
  const label = `${className} ${active.band}`
  return (
    <div className={css.rasterHistogram}>
      <div className={css.controlRow}>
        <span className={css.muted} id={labelId}>{t('histogramTitle')}</span>
        {raster.bands.length > 1 ? (
          <label className={css.fieldLabel}>
            {t('histogramBand')}
            <select className={css.select} value={channel}
              onChange={(event) => { setChannel(Number(event.target.value)) }}>
              {raster.bandStats.map((stats, index) => (
                <option key={index} value={index}>{t(rgbLabels[index] ?? 'band')} {stats.band}</option>
              ))}
            </select>
          </label>
        ) : <span className={css.muted}>{label}</span>}
      </div>
      {active.range ? (
        <>
          <svg className={css.histogramSvg} data-testid="gis-raster-histogram" role="img"
            aria-labelledby={labelId} viewBox="0 0 324 42" preserveAspectRatio="none">
            <path className={css.histogramAxis} d="M2 2 V40 H322" />
            {active.counts.map((count, index) => {
              if (count === 0) return null
              const height = Math.max(1, Math.round(count / peak * 38))
              return <rect key={index} x={index * 10 + 4} y={40 - height} width={8} height={height} className={css.histogramBar} />
            })}
          </svg>
          <div className={css.histogramRange}>
            <span>{String(active.range[0])}</span>
            <span>{String(active.range[1])}</span>
          </div>
        </>
      ) : <div className={css.muted}>{t('histogramEmpty')}</div>}
      <div className={css.muted}>
        {t('rasterValidPixels').replace('{count}', fmtNum(active.validPixels))
          .replace('{total}', fmtNum(raster.sampledWidth * raster.sampledHeight))}
        {active.noData !== null && ` · ${t('rasterNoData')} ${active.noData}`}
        {active.range && ` · ${t('histogramMeaning')}`}
      </div>
    </div>
  )
}

/**
 * Render the active raster preview and optional comparison.
 * @param props - Raster settings, latest read, and comparison controls.
 * @returns Raster studio section.
 */
export function RasterPanel({
  datasetName, source, onRetry, maxBands, bands, setBands, stretchMode, setStretchMode, stretchLow, setStretchLow,
  stretchHigh, setStretchHigh, noDataMask, setNoDataMask, reads, comparison, overlayControls, t,
}: RasterPanelProps) {
  const { raster, rasterLoading, rasterError } = reads
  const {
    overlayError,
    compareRaster, setCompareRaster, compareMode, setCompareMode, swipePos, setSwipePos,
  } = comparison
  const bandOptions = useMemo(() => Array.from({ length: Math.min(256, maxBands) }, (_, index) => (
    <option key={index} value={index + 1}>{index + 1}</option>
  )), [maxBands])
  const sampleRatio = raster ? raster.sampledWidth * raster.sampledHeight / (source.width * source.height) : 1
  const units = raster?.crs === source.crs ? source.units : null
  const coverageMessage = (coverage: 'no-overlap' | 'all-nodata') => t(coverage === 'no-overlap' ? 'rasterNoOverlap' : 'rasterAllNoData')

  return (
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

        {maxBands > 1 && (bands.length === 1 ? (
          <label className={css.fieldLabel}>
            <span>{t('band')}</span>
            <select
              className={css.select}
              data-testid="gis-raster-band-1"
              value={bands[0] ?? 1}
              onChange={(e) => { setBands([Number(e.target.value)]) }}
            >
              {bandOptions}
            </select>
          </label>
        ) : (
          <>
            {([0, 1, 2] as const).map(ch => (
              <label key={ch} className={css.fieldLabel}>
                <span>{t(rgbLabels[ch])}</span>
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
                  {bandOptions}
                </select>
              </label>
            ))}
          </>
        ))}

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
        {overlayControls}
        {compareRaster && (
          <>
            {(['swipe', 'side-by-side'] as CompareMode[]).map(mode => (
              <button
                key={mode}
                type="button"
                data-testid={`gis-compare-mode-${mode}`}
                className={`${css.btn} ${compareMode === mode ? css.btnActive : ''}`}
                aria-pressed={compareMode === mode}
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
        <div className={source.comparable ? css.alert : css.notice} role={source.comparable ? 'alert' : 'status'} data-testid="gis-overlay-error">
          <span>{overlayError === 'NO_OVERLAP' ? coverageMessage('no-overlap')
            : overlayError === 'NO_VALID_DATA' ? coverageMessage('all-nodata') : errorMessage(overlayError, t)}
          {source.comparable && ` (${overlayError})`}</span>
          {comparison.canCompare && <button type="button" className={css.btn}
            onClick={() => void comparison.addOverlay()}>{t('retry')}</button>}
        </div>
      )}
      {rasterLoading && <span role="status" className={css.muted}>{t('loading')}</span>}
      {rasterError && (
        <div className={css.alert} role="alert">
          <span>{errorMessage(rasterError, t)}{rasterError !== 'viewInterrupted' && ` (${rasterError})`}</span>
          <button type="button" className={css.btn} onClick={onRetry}>{t('retry')}</button>
        </div>
      )}

      {raster && raster.coverage !== 'valid' && (
        <div className={css.notice} role="status" data-testid="gis-raster-empty" data-coverage={raster.coverage}>
          {coverageMessage(raster.coverage)}
        </div>
      )}
      {raster && (
        <>
          {compareRaster && compareMode === 'side-by-side' ? (
            <div className={css.sideBySideGrid} data-testid="gis-raster-side-by-side">
              <div className={css.sideBySidePanel}>
                <span className={css.sideBySideLabel}>{datasetName}</span>
                <div className={css.rasterStage}>
                  <RasterImage view={raster} units={units} testId="gis-band-preview" className={css.rasterImg} t={t} />
                </div>
              </div>
              <div className={css.sideBySidePanel}>
                <span className={css.sideBySideLabel}>{compareRaster.path}</span>
                <div className={css.rasterStage}>
                  <RasterImage key={compareRaster.path} view={compareRaster.view} units={units} testId="gis-compare-raster-preview" className={css.rasterImg} t={t} />
                </div>
              </div>
            </div>
          ) : (
            <div className={css.rasterStage}>
              <div
                className={css.rasterFit}
                style={{ aspectRatio: `${raster.sampledWidth} / ${raster.sampledHeight}` }}
                data-testid="gis-raster-stage"
              >
                <RasterImage view={raster} units={units} testId="gis-band-preview" className={css.rasterImg}
                  clip={compareRaster ? `inset(0 ${100 - swipePos}% 0 0)` : undefined} t={t} />
                {compareRaster && (
                  <>
                    <RasterImage view={compareRaster.view} units={units} testId="gis-compare-raster-preview"
                      className={css.rasterOverlayImg} clip={`inset(0 0 0 ${swipePos}%)`} t={t} />
                    <SwipeDivider position={swipePos} onPositionChange={setSwipePos} label={t('swipePosition')} />
                  </>
                )}
              </div>
            </div>
          )}

          <div className={css.muted} data-testid="gis-raster-stats">
            {raster.sampledWidth} × {raster.sampledHeight} · {raster.dataType}
            {sampleRatio < 1 && ` · ${t('rasterSamplingRate')
              .replace('{source}', `${fmtNum(source.width)} × ${fmtNum(source.height)}`)
              .replace('{percent}', sampleRatio < 0.001 ? '<0.1' : fmtNum(sampleRatio * 100, 1))}`}
            {' · '}{t('rasterOverviews')}: {raster.overviews}
          </div>

          {raster.coverage !== 'no-overlap' && <RasterHistogram key={raster.bands.join(',')} raster={raster} t={t} />}
        </>
      )}
    </section>
  )
}
