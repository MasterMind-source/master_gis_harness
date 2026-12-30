/** Vector map controls, overlay legend, and paginated attribute table. */
import type { Dispatch, ReactNode, SetStateAction } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { maxSelectionFeatures } from '../click-back.ts'
import { vectorPreviewBudget, type DatasetLayer, type MapFeature, type PreviewWindow } from '../types.ts'
import type { GisKey } from './locales.ts'
import { MapView, paletteSwatch, paletteSwatches, type LayerPalette, type MapLayerSpec } from './MapView.tsx'
import { errorMessage, fmtNum, pageSize, type useDatasetReads } from './useDatasetReads.tsx'
import type { useFeatureSelection } from './useFeatureSelection.tsx'
import { useOrderedMapLayers, type useOverlays } from './useOverlays.tsx'
import type { CompareMode } from './view-state.ts'
import css from './GisPreview.module.css'

const maxOffset = 20000

function composePreview(layers: MapLayerSpec[]) {
  let features: number = vectorPreviewBudget.features
  let vertices: number = vectorPreviewBudget.vertices
  let limited = false
  const visible = layers.filter(layer => layer.visible)
    .map<{ layer: MapLayerSpec; drawn: MapFeature[] }>(layer => ({ layer, drawn: [] }))
  const count = Math.max(0, ...visible.map(({ layer }) => layer.features.length))
  // Take features in sample order, alternating visible layers when they compete for space.
  for (let index = 0; index < count && features > 0 && vertices > 0; index++) {
    for (const { layer, drawn } of visible) {
      const feature = layer.features[index]
      if (!feature) continue
      const size = feature.shapes.reduce((sum, shape) => sum
        + shape.paths.reduce((points, path) => points + path.length, 0), 0)
      if (features === 0 || size > vertices) continue
      drawn.push(feature)
      features--
      vertices -= size
    }
  }
  const trimmed = new Map<MapLayerSpec, MapLayerSpec>()
  for (const { layer, drawn } of visible) {
    if (drawn.length !== layer.features.length) {
      limited = true
      trimmed.set(layer, { ...layer, features: drawn })
    }
  }
  return {
    layers: limited ? layers.map(layer => trimmed.get(layer) ?? layer) : layers,
    features: vectorPreviewBudget.features - features,
    vertices: vectorPreviewBudget.vertices - vertices,
    limited,
  }
}

function featureExtent(feature: MapFeature | null): PreviewWindow | null {
  if (!feature) return null
  let west = Infinity
  let east = -Infinity
  let south = Infinity
  let north = -Infinity
  for (const shape of feature.shapes) {
    for (const path of shape.paths) {
      for (const [x, y] of path) {
        if (x === undefined || y === undefined) continue
        west = Math.min(west, x)
        east = Math.max(east, x)
        south = Math.min(south, y)
        north = Math.max(north, y)
      }
    }
  }
  return west === Infinity ? null : { west, east, south, north }
}

function legendFields(features: MapFeature[], t: VectorPanelProps['t']) {
  const fields = new Set<string>()
  for (const feature of features) {
    const field = Object.entries(feature.properties).find(([, value]) => typeof value === 'number' && Number.isFinite(value))
    fields.add(field?.[0] ?? t('fidColumn'))
  }
  return [...fields].join(', ')
}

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
  wholeLayer: boolean
  comparable: boolean
  onRetry: () => void
  overlayControls: ReactNode
  reads: Pick<ReturnType<typeof useDatasetReads>,
    'viewport' | 'viewportLoading' | 'viewportError' | 'attributes' | 'attributesLoading' | 'attributesError'>
  selection: Pick<ReturnType<typeof useFeatureSelection>,
    'selectedFid' | 'selectedFids' | 'selectedOverlay' | 'highlightedFeature' | 'highlightedBounds' | 'focusBounds'
    | 'focusNonce' | 'fidNotice' | 'locateFid' | 'selectMapFeature' | 'toggleTableFid'>
  comparison: Pick<ReturnType<typeof useOverlays>,
    'overlays' | 'primaryVisible' | 'primaryOpacity' | 'primaryPalette' | 'layerOrder' | 'moveLayer' | 'removeOverlay'
    | 'updateLayerProp' | 'overlayError' | 'addOverlay' | 'canCompare'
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
  totalRows, wholeLayer, comparable, onRetry, reads, selection, comparison, overlayControls, t,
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
  const draw = useMemo(() => composePreview(orderedMapLayers), [orderedMapLayers])
  const legend = useMemo(() => draw.layers
    .filter(spec => spec.visible && spec.features.length > 0)
    .map(spec => ({
      spec,
      fields: spec.palette === 'viridis' || spec.palette === 'categorical' ? legendFields(spec.features, t) : '',
    })), [draw.layers, t])
  const shownFeatures = draw.layers.find(item => item.id === 'primary' && item.visible)?.features.length ?? 0
  const sampleRate = wholeLayer && totalRows !== null && totalRows > 0
    ? t('featureSamplingRate').replace('{count}', fmtNum(totalRows))
      .replace('{percent}', shownFeatures > 0 && shownFeatures / totalRows < 0.001 ? '<0.1' : fmtNum(shownFeatures / totalRows * 100, 1))
    : ''
  const units = selectedLayer.units
  const linearUnit = units?.kind === 'projected' ? units.linearUnit : ''
  const unit = units?.kind === 'geographic' ? '°' : linearUnit ? ` ${linearUnit}` : ''
  const mapText = (key: GisKey) => key === 'projectedCoordinates'
    ? t(key).replace('{unit}', unit)
    : t(key)
  const located = useMemo(() => highlightedFeature && (highlightedBounds ?? featureExtent(highlightedFeature)),
    [highlightedFeature, highlightedBounds])
  const axisRange = (low: number, high: number) => low === high ? `${fmtNum(low, 8)}${unit}`
    : `${fmtNum(low, 8)}…${fmtNum(high, 8)}${unit}`
  const emptyExtent = viewport && viewport.features.length === 0 && !viewportLoading && !viewportError
  const stalePage = offset > 0 && attributes?.rows.length === 0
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
                {fmtNum(shownFeatures)} {t('sampledFeatures')}{sampleRate && ` · ${sampleRate}`}
                {viewport.bounds && viewport.sampleLimited ? ` · ${t('sampleLimited')}` : ''}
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
                  aria-pressed={compareMode === mode}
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
            <span>{errorMessage(viewportError, t)}{viewportError !== 'viewInterrupted' && ` (${viewportError})`}</span>
            <button type="button" className={css.btn} onClick={onRetry}>{t('retry')}</button>
          </div>
        )}

        {emptyExtent && <div className={css.notice} role="status" data-testid="gis-vector-empty">{t('emptyView')}</div>}
        <MapView
          key={layer}
          crs={viewport?.crs || selectedLayer.crs}
          layers={draw.layers}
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
          t={mapText}
        />
        {located && (
          <div className={css.muted} data-testid="gis-feature-coordinates">
            {t(highlightedBounds ? 'featureCoordinates' : 'sampledFeatureCoordinates')}
            {' · '}{t('axisX')} {axisRange(located.west, located.east)}
            {' · '}{t('axisY')} {axisRange(located.south, located.north)}
          </div>
        )}
        {orderedMapLayers.length > 1 && (
          <div className={css.notice} data-testid="gis-overlay-draw-budget">
            {t('overlayDrawBudget')
              .replace('{features}', fmtNum(draw.features)).replace('{featureLimit}', fmtNum(vectorPreviewBudget.features))
              .replace('{vertices}', fmtNum(draw.vertices)).replace('{vertexLimit}', fmtNum(vectorPreviewBudget.vertices))}
            {draw.limited && ` · ${t('overlayDrawLimited')}`}
          </div>
        )}

        <div className={css.layerList} data-testid="gis-layer-panel">
          <div className={css.controlRow}>
            {overlayControls}
          </div>
          {overlayError && (
            <div className={comparable ? css.alert : css.notice} role={comparable ? 'alert' : 'status'} data-testid="gis-overlay-error">
              <span>{errorMessage(overlayError, t)}{comparable && ` (${overlayError})`}</span>
              {comparison.canCompare && <button type="button" className={css.btn}
                onClick={() => void comparison.addOverlay()}>{t('retry')}</button>}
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
            {legend.map(({ spec, fields }) => (
              <div key={spec.id} className={css.legendGroup}>
                <div className={css.controlRow}>
                  {!fields && <span aria-hidden="true" className={css.swatch} style={{ background: paletteSwatch(spec.palette), opacity: spec.opacity }} />}
                  <span>{spec.label}{fields && ` · ${fields}`}</span>
                </div>
                {fields && <>
                  <div className={css.controlRow}>
                    {paletteSwatches(spec.palette).map((hex, index) => (
                      <span key={hex} className={css.legendChip}>
                        <span aria-hidden="true" className={css.swatch} style={{ background: hex, opacity: spec.opacity }} />
                        {t('legendClass').replace('{class}', String(index))}
                      </span>
                    ))}
                  </div>
                  <span className={css.muted}>{t('legendClassRule')}</span>
                </>}
              </div>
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
              {' · '}{t('attributePageSize').replace('{count}', fmtNum(pageSize))}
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
            <span>{errorMessage(attributesError, t)}{attributesError !== 'stalePage' && ` (${attributesError})`}</span>
            <button type="button" className={css.btn} onClick={onRetry}>{t('retry')}</button>
          </div>
        )}
        {stalePage && <div className={css.alert} role="status">
          <span>{t('emptyStalePage')}</span>
          <button type="button" className={css.btn} onClick={() => { setOffset(0) }}>{t('firstPage')}</button>
        </div>}
        {attributes?.rows.length === 0 && !stalePage && <div className={css.notice} role="status">{t('emptyTable')}</div>}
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
