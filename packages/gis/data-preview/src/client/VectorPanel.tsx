/** Vector map controls, overlay legend, and paginated attribute table. */
import type { Dispatch, ReactNode, SetStateAction } from 'react'
import { useEffect, useRef, useState } from 'react'
import { maxSelectionFeatures } from '../click-back.ts'
import type { DatasetLayer, PreviewWindow } from '../types.ts'
import type { GisKey } from './locales.ts'
import { MapView, paletteSwatch, paletteSwatches, type LayerPalette } from './MapView.tsx'
import { errorMessage, fmtNum, pageSize, type useDatasetReads } from './useDatasetReads.tsx'
import type { useFeatureSelection } from './useFeatureSelection.tsx'
import { useOrderedMapLayers, type useOverlays } from './useOverlays.tsx'
import type { CompareMode } from './view-state.ts'
import css from './GisPreview.module.css'

const maxOffset = 20000

function attributeScrollDirection({ scrollWidth, clientWidth, scrollLeft }: HTMLDivElement) {
  const end = scrollWidth - clientWidth
  if (end <= 0) return null
  if (scrollLeft < 0.5) return '→'
  if (scrollLeft >= end - 0.5) return '←'
  return '↔'
}

interface VectorPanelProps {
  datasetName: string
  layers: DatasetLayer[]
  selectedLayer: DatasetLayer
  layer: number
  onLayerChange: (layer: number) => void
  offset: number
  setOffset: Dispatch<SetStateAction<number>>
  setWindowBounds: (bounds: PreviewWindow | null) => void
  totalRows: number | null
  overlayControls: ReactNode
  reads: Pick<ReturnType<typeof useDatasetReads>,
    'viewport' | 'viewportLoading' | 'viewportError' | 'attributes' | 'attributesLoading' | 'attributesError'>
  selection: Pick<ReturnType<typeof useFeatureSelection>,
    'selectedFid' | 'selectedFids' | 'selectedOverlay' | 'highlightedFeature' | 'highlightedBounds' | 'focusBounds'
    | 'focusNonce' | 'fidNotice' | 'locateFid' | 'selectMapFeature' | 'toggleTableFid'>
  comparison: Pick<ReturnType<typeof useOverlays>,
    'overlays' | 'primaryVisible' | 'primaryOpacity' | 'primaryPalette' | 'layerOrder' | 'moveLayer' | 'removeOverlay'
    | 'updateLayerProp' | 'overlayError'
    | 'compareMode' | 'setCompareMode' | 'swipePos' | 'setSwipePos'>
  t: (key: GisKey) => string
}

/**
 * Render the active vector map and attributes, with a directional hint when columns overflow.
 * @param props - Layer, current reads, feature selection, and comparison controls.
 * @returns Vector map and attribute table sections.
 */
export function VectorPanel({
  datasetName, layers, selectedLayer, layer, onLayerChange, offset, setOffset, setWindowBounds,
  totalRows, reads, selection, comparison, overlayControls, t,
}: VectorPanelProps) {
  const { viewport, viewportLoading, viewportError, attributes, attributesLoading, attributesError } = reads
  const {
    selectedFid, selectedFids, selectedOverlay, highlightedFeature, highlightedBounds,
    focusBounds, focusNonce, fidNotice, locateFid, selectMapFeature, toggleTableFid,
  } = selection
  const {
    moveLayer, removeOverlay, updateLayerProp, overlayError,
    compareMode, setCompareMode, swipePos, setSwipePos,
  } = comparison
  const orderedMapLayers = useOrderedMapLayers(datasetName, selectedLayer, viewport, comparison)
  const lastOffset = totalRows === null
    ? (attributes?.more ? offset + pageSize : offset)
    : Math.min(maxOffset, Math.floor(Math.max(0, totalRows - 1) / pageSize) * pageSize)
  const hasMorePages = offset < Math.min(maxOffset, lastOffset)
  const shownPage = Math.floor(offset / pageSize) + 1
  const shownRange = attributes?.rows.length ? `${fmtNum(offset + 1)}–${fmtNum(offset + attributes.rows.length)}` : attributes ? '0' : ''
  const attributeScroller = useRef<HTMLDivElement>(null)
  const [scrollDirection, setScrollDirection] = useState<ReturnType<typeof attributeScrollDirection>>(null)

  useEffect(() => {
    const scroller = attributeScroller.current
    const table = scroller?.firstElementChild
    if (!scroller || !table) return
    const measure = () => { setScrollDirection(attributeScrollDirection(scroller)) }
    const observer = new ResizeObserver(measure)
    observer.observe(scroller)
    observer.observe(table)
    measure()
    return () => { observer.disconnect() }
  }, [attributes])

  return (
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
                onChange={(e) => { onLayerChange(Number(e.target.value)) }}
              >
                {layers.map((item, idx) => <option key={idx} value={idx}>{item.name}</option>)}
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
          onSelectFeature={selectMapFeature}
          onLoadWindow={(next) => { setWindowBounds(next) }}
          onResetExtent={() => { setWindowBounds(null) }}
          t={t}
        />

        <div className={css.layerList} data-testid="gis-layer-panel">
          <div className={css.controlRow}>
            {overlayControls}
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
              <span className={css.layerName} title={spec.label}>{spec.label}</span>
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

      <section className={`${css.card} ${css.attributes}`} style={{ flexBasis: 'auto' }} aria-label={t('rows')}>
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
        {attributes && scrollDirection && (
          <span className={css.muted} data-testid="gis-attribute-scroll-hint">
            <span aria-hidden="true">{scrollDirection}</span> {t('attributeScrollHint')}
          </span>
        )}
        {attributes && (
          <div
            ref={attributeScroller}
            className={css.tableWrap}
            style={{ maxBlockSize: 'max(6rem, 14cqh)', scrollPaddingBlockStart: '2rem' }}
            onScroll={(e) => { setScrollDirection(attributeScrollDirection(e.currentTarget)) }}
          >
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
                          onChange={() => { toggleTableFid(row.id, active) }}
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
  )
}
