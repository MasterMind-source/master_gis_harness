/** Raster studio controls, comparison views, and sample statistics. */
import type { Dispatch, SetStateAction } from 'react'
import type { GisKey } from './locales.ts'
import { SwipeDivider } from './SwipeDivider.tsx'
import { errorMessage, type RasterSettings, type useDatasetReads } from './useDatasetReads.tsx'
import type { useOverlays } from './useOverlays.tsx'
import type { CompareMode, NoDataMaskMode, StretchMode } from './view-state.ts'
import css from './GisPreview.module.css'

interface RasterPanelProps extends RasterSettings {
  datasetName: string
  maxBands: number
  bands: number[]
  setBands: Dispatch<SetStateAction<number[]>>
  setStretchMode: (mode: StretchMode) => void
  setStretchLow: (low: number) => void
  setStretchHigh: (high: number) => void
  setNoDataMask: (mode: NoDataMaskMode) => void
  reads: Pick<ReturnType<typeof useDatasetReads>, 'raster' | 'rasterLoading' | 'rasterError'>
  comparison: Pick<ReturnType<typeof useOverlays>,
    'overlayInput' | 'setOverlayInput' | 'overlayError' | 'overlayLoading' | 'addOverlay'
    | 'compareRaster' | 'setCompareRaster' | 'compareMode' | 'setCompareMode' | 'swipePos' | 'setSwipePos'>
  t: (key: GisKey) => string
}

/**
 * Render the active raster preview and optional comparison.
 * @param props - Raster settings, latest read, and comparison controls.
 * @returns Raster studio section.
 */
export function RasterPanel({
  datasetName, maxBands, bands, setBands, stretchMode, setStretchMode, stretchLow, setStretchLow,
  stretchHigh, setStretchHigh, noDataMask, setNoDataMask, reads, comparison, t,
}: RasterPanelProps) {
  const { raster, rasterLoading, rasterError } = reads
  const {
    overlayInput, setOverlayInput, overlayError, overlayLoading, addOverlay,
    compareRaster, setCompareRaster, compareMode, setCompareMode, swipePos, setSwipePos,
  } = comparison
  const activeHistogram = raster?.histogram[0] ?? []
  const maxHistBin = Math.max(1, ...activeHistogram)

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
                <span className={css.sideBySideLabel}>{datasetName}</span>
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
                className={css.rasterFit}
                style={{ aspectRatio: `${raster.sampledWidth} / ${raster.sampledHeight}` }}
                data-testid="gis-raster-stage"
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
                    <SwipeDivider position={swipePos} onPositionChange={setSwipePos} label={t('swipePosition')} />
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
  )
}
