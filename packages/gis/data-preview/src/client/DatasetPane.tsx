/** Metadata-first GIS preview with a cancellable read for the latest selected view. */
import { useEffect, useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { DatasetPreview, DatasetPreviewRequest, DatasetPreviewResult, GisPreview, PreviewWindow } from '../types.ts'
import { MapView } from './MapView.tsx'
import { readWithBusyRetry } from './read-preview.ts'
import { zh, type GisKey } from './locales.ts'

export type InspectDataset = (sessionId: SessionId, path: string, request: DatasetPreviewRequest, signal: AbortSignal) => Promise<DatasetPreviewResult>
type Metadata = Extract<DatasetPreview, { kind: 'metadata' }>
type DatasetProps = { sessionId: SessionId; path: string; signal: AbortSignal; inspect: InspectDataset; t: (key: GisKey) => string }
type ViewSelection = { layer: number; offset: number; window: PreviewWindow | null; band: number }
type ViewRead = { selection: ViewSelection; result: DatasetPreviewResult; lastView: DatasetPreview | null }

const pageSize = 25
const maxOffset = 20000
const factsStyle = {
  display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(95px, 1fr))',
  margin: 0, columnGap: 12, rowGap: 4, fontVariantNumeric: 'tabular-nums',
} as const
const number = (value: number, digits = 0) => value.toLocaleString(undefined, { maximumFractionDigits: digits })

function message(code: string, t: DatasetProps['t']) {
  if (code === 'TOO_LARGE') return t('datasetCap')
  return t(Object.hasOwn(zh, code) ? code as GisKey : 'READ_FAILED')
}

export function DatasetPane({ sessionId, path, signal, inspect, t }: DatasetProps) {
  const [metadata, setMetadata] = useState<DatasetPreviewResult | null>(null)
  const [revision, refresh] = useState(0)
  const props = { sessionId, path, signal, inspect, t }
  const retry = () => { setMetadata(null); refresh(value => value + 1) }
  useEffect(() => {
    const controller = new AbortController()
    const owned = AbortSignal.any([controller.signal, signal])
    void readWithBusyRetry(() => inspect(sessionId, path, { kind: 'metadata' }, owned), owned).then(result => {
      if (!owned.aborted) setMetadata(result)
    })
    return () => controller.abort()
  }, [sessionId, path, signal, inspect, revision])

  return <div data-testid="gis-dataset-view" style={{ display: 'grid', gap: 12 }}>
    {!metadata && <p role="status">{t('loading')}</p>}
    {metadata?.ok && metadata.value.kind === 'metadata' &&
      <DatasetView key={metadata.value.revision} {...props} metadata={metadata.value} refresh={retry} />}
    {metadata && (!metadata.ok || metadata.value.kind !== 'metadata') && <p role="alert">
      {message(metadata.ok ? 'READ_FAILED' : metadata.code, t)}{' '}
      <button onClick={retry}>{t('retry')}</button>
    </p>}
  </div>
}

function DatasetView({ metadata, refresh, sessionId, path, signal, inspect, t }:
  DatasetProps & { metadata: Metadata; refresh: () => void }) {
  const [selection, setSelection] = useState<ViewSelection>({ layer: 0, offset: 0, window: null, band: 1 })
  const [read, setRead] = useState<ViewRead | null>(null)
  const { layer, offset, window, band } = selection
  const selected = metadata.layers[layer]
  const readable = !!metadata.raster || !!selected
  useEffect(() => {
    if (!readable) return
    const controller = new AbortController()
    const owned = AbortSignal.any([controller.signal, signal])
    const request: DatasetPreviewRequest = metadata.raster
      ? { kind: 'raster', revision: metadata.revision, band }
      : { kind: 'vector', revision: metadata.revision, layer, offset, window }
    void readWithBusyRetry(() => inspect(sessionId, path, request, owned), owned).then(result => {
      if (!owned.aborted) setRead(previous =>
        ({ selection, result, lastView: result.ok ? result.value : result.code === 'CHANGED' ? null : previous?.lastView ?? null }))
    })
    return () => controller.abort()
  }, [metadata, inspect, sessionId, path, signal, readable, layer, offset, window, band, selection])

  const pending = readable && read?.selection !== selection
  const settled = pending ? null : read?.result
  const failure = settled && !settled.ok ? settled.code : ''
  const view = read?.lastView
  const vector = view?.kind === 'vector' && view.layer === layer ? view : null
  const raster = view?.kind === 'raster' && view.band === band ? view : null
  const bounds = vector?.bounds
  const page = vector?.offset === offset ? vector : null
  const total = selected?.featureCount ?? null
  const lastOffset = total === null ? (page?.more ? offset + pageSize : offset)
    : Math.min(maxOffset, Math.floor(Math.max(0, total - 1) / pageSize) * pageSize)
  const more = offset < Math.min(maxOffset, lastOffset)
  const reading = page?.rows.length ? `${number(offset + 1)}–${number(offset + page.rows.length)}` : page ? '0' : ''
  const shownPage = Math.floor(offset / pageSize) + 1
  const map: GisPreview | null = selected && vector?.features.length && bounds ? {
    name: metadata.name, path, format: metadata.format, sha256: '', image: '', layers: [],
    source: { sessionId, callId: null, qc: null },
    bbox: [bounds.west, bounds.south, bounds.east, bounds.north],
    map: { crs: selected.crs, layers: [{ name: selected.name, features: vector.features }] },
  } : null

  return <>
    <header><h3 style={{ margin: 0 }}>{metadata.name}</h3>
      <small>{metadata.format} · {number(metadata.bytes / 1048576, 2)} MiB</small>
    </header>
    {selected && <>
      <label style={{ display: 'grid', gap: 4 }}>{t('currentLayer')}
        {' '}{metadata.layers.length > 1 && <small>{t('layersShown')} {metadata.layers.length}/{metadata.totalLayers}</small>}
        <select value={layer} onChange={event => {
          const next = Number(event.target.value)
          setSelection(current => ({ ...current, layer: next, offset: 0, window: null }))
        }}>
          {metadata.layers.map((item, index) => <option key={index} value={index}>{item.name}</option>)}
        </select>
      </label>
      <dl data-testid="gis-layer-summary" style={factsStyle}>
        <div><dt>{t('crs')}</dt><dd style={{ margin: 0 }}>{selected.crs || t('unknownCount')}</dd></div>
        <div><dt>{t('geometry')}</dt><dd style={{ margin: 0 }}>{selected.geometry}</dd></div>
        <div><dt>{t('featureTotal')}</dt><dd style={{ margin: 0 }}>{total === null ? t('unknownCount') : number(total)}</dd></div>
      </dl>
    </>}
    {metadata.raster && <>
      <div data-testid="gis-raster-overview">{metadata.raster.width} × {metadata.raster.height}
        {' · '}{metadata.raster.crs || t('unknownCount')}
        {metadata.raster.resolution && <> · {metadata.raster.resolution.map(value => Number(value.toPrecision(6))).join(' × ')}</>}
      </div>
      <label>{t('band')} ({metadata.raster.bands}){' '}
        <select value={band} onChange={event => {
          const next = Number(event.target.value)
          setSelection(current => ({ ...current, band: next }))
        }}>
          {Array.from({ length: Math.min(256, metadata.raster.bands) }, (_, index) =>
            <option key={index} value={index + 1}>{index + 1}</option>)}
        </select>
      </label>
    </>}
    {pending && <p role="status" style={{ margin: 0 }}>{t('loading')}</p>}
    {selected && <>
      <section aria-label={t('mapSample')} style={{ display: 'grid', gap: 6 }}>
        <header style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', justifyContent: 'space-between' }}>
          <strong>{t('mapSample')}</strong>
          {window && <button onClick={() => setSelection(current => ({ ...current, window: null }))}>{t('fullExtent')}</button>}
        </header>
        {vector && <>
          <small data-testid="gis-map-sample">{number(vector.features.length)} {t('sampledFeatures')}
            {vector.sampleLimited ? ` · ${t('sampleLimited')}` : ''}
          </small>
          {bounds && <small data-testid="gis-map-sample-bounds" style={{ fontVariantNumeric: 'tabular-nums' }}>
            {t('sampleBounds')} X {number(bounds.west, 7)}–{number(bounds.east, 7)}
            {' · '}Y {number(bounds.south, 7)}–{number(bounds.north, 7)}
          </small>}
          {map ? <MapView key={JSON.stringify(bounds)} result={map} comparison={null} t={t}
            onLoadWindow={next => setSelection(current => ({ ...current, window: next }))} /> : <p>{t('emptyView')}</p>}
        </>}
      </section>
      <section aria-label={t('rows')} style={{ display: 'grid', gap: 6 }}>
        <strong>{t('rows')}</strong>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
          <span data-testid="gis-attribute-page">{t('page')} {number(shownPage)}
            {reading && <> · {t('recordsShown')} {reading}</>}</span>
          <button disabled={!offset}
            onClick={() => setSelection(current => ({ ...current, offset: Math.max(0, current.offset - pageSize) }))}>{t('previous')}</button>
          <button disabled={!more} onClick={() => setSelection(current => ({
            ...current, offset: Math.min(maxOffset, lastOffset, current.offset + pageSize),
          }))}>{t('next')}</button>
        </div>
        <small>{t('fullLayerOrder')}{total !== null && total > maxOffset + pageSize
          ? ` · ${t('pageLimit')} ${number(maxOffset + pageSize)}` : ''}</small>
        {page && <>
          {page.totalFields > page.fields.length && <small>{t('fieldsShown')} {page.fields.length}/{page.totalFields}</small>}
          <div style={{ overflow: 'auto', maxHeight: 320 }}>
            <table data-testid="gis-attribute-table" style={{ borderSpacing: '12px 6px', whiteSpace: 'nowrap', textAlign: 'left' }}>
              <thead><tr><th scope="col">FID</th>{page.fields.map((field, index) =>
                <th key={index} scope="col" title={field.type}>{field.name}</th>)}</tr></thead>
              <tbody>{page.rows.map(row => <tr key={row.id}><td>{row.id}</td>
                {row.values.map((value, index) => <td key={index}>{value === null ? '—' : String(value)}</td>)}</tr>)}
              </tbody>
            </table>
          </div>
        </>}
      </section>
    </>}
    {raster && <>
      <small>{t('rasterSample')}</small>
      <img data-testid="gis-band-preview" src={raster.image} alt={t('alt')} style={{ width: '100%', height: 'auto' }} />
      <div>{raster.sampledWidth} × {raster.sampledHeight} · {raster.dataType} · NoData {raster.noData ?? '—'}
        {raster.range && <> · {raster.range.join(' … ')}</>}
      </div>
    </>}
    {failure && <p role="alert">{message(failure, t)}{' '}
      <button onClick={() => {
        if (failure === 'CHANGED') refresh()
        else setSelection(current => ({ ...current }))
      }}>{t('retry')}</button>
    </p>}
    {!readable && <p>{t('emptyView')}</p>}
  </>
}
