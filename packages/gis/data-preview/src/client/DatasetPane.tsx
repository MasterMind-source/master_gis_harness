/** Metadata-first GIS preview. Attribute pages and map requests have bounded responses. */
import { useEffect, useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { DatasetPreview, DatasetPreviewRequest, DatasetPreviewResult, GisPreview, PreviewWindow } from '../types.ts'
import { MapView } from './MapView.tsx'
import { zh, type GisKey } from './locales.ts'

export type InspectDataset = (sessionId: SessionId, path: string, request: DatasetPreviewRequest, signal: AbortSignal) => Promise<DatasetPreviewResult>
type Metadata = Extract<DatasetPreview, { kind: 'metadata' }>

export function DatasetPane({ sessionId, path, signal, inspect, t }: {
  sessionId: SessionId; path: string; signal: AbortSignal; inspect: InspectDataset; t: (key: GisKey) => string
}) {
  const [metadata, setMetadata] = useState<Metadata | null>(null)
  const [view, setView] = useState<DatasetPreview | null>(null)
  const [failure, setFailure] = useState('')
  const [loading, setLoading] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [retry, setRetry] = useState(0)
  const [layer, setLayer] = useState(0)
  const [offset, setOffset] = useState(0)
  const [window, setWindow] = useState<PreviewWindow | null>(null)
  const [band, setBand] = useState(1)
  useEffect(() => {
    const controller = new AbortController()
    const owned = AbortSignal.any([controller.signal, signal])
    setMetadata(null); setView(null); setFailure('')
    setLayer(0); setOffset(0); setWindow(null); setBand(1)
    void inspect(sessionId, path, { kind: 'metadata' }, owned).then(result => {
      if (owned.aborted) return
      if (result.ok && result.value.kind === 'metadata') setMetadata(result.value)
      else setFailure(result.ok ? 'READ_FAILED' : result.code)
    }).catch(() => { if (!owned.aborted) setFailure('READ_FAILED') })
    return () => controller.abort()
  }, [sessionId, path, signal, inspect, refresh])

  useEffect(() => {
    if (!metadata || (!metadata.raster && !metadata.layers.length)) return
    const controller = new AbortController()
    const owned = AbortSignal.any([controller.signal, signal])
    setLoading(true); setFailure('')
    const request: DatasetPreviewRequest = metadata.raster
      ? { kind: 'raster', revision: metadata.revision, band }
      : { kind: 'vector', revision: metadata.revision, layer, offset, window }
    void inspect(sessionId, path, request, owned).then(result => {
      if (owned.aborted) return
      if (result.ok) setView(result.value)
      else { setView(null); setFailure(result.code) }
    }).catch(() => { if (!owned.aborted) { setView(null); setFailure('READ_FAILED') } })
      .finally(() => { if (!owned.aborted) setLoading(false) })
    return () => controller.abort()
  }, [metadata, inspect, sessionId, path, signal, layer, offset, window, band, retry])

  const selected = metadata?.layers[layer]
  const vector = view?.kind === 'vector' && view.layer === layer ? view : null
  const raster = view?.kind === 'raster' && view.band === band ? view : null
  const bounds = vector?.bounds
  // MapView uses only this layer in its native CRS, so mixed-CRS packages stay readable.
  const map: GisPreview | null = metadata && selected && vector?.features.length && bounds ? {
    name: metadata.name, path, format: metadata.format, sha256: '', image: '', layers: [],
    source: { sessionId, callId: null, qc: null },
    bbox: [bounds.west, bounds.south, bounds.east, bounds.north],
    map: { crs: selected.crs, layers: [{ name: selected.name, features: vector.features }] },
  } : null
  const error = failure === 'TOO_LARGE' ? t('datasetCap') : t(failure in zh ? failure as GisKey : 'READ_FAILED')
  return <div data-testid="gis-dataset-view" style={{ display: 'grid', gap: 12 }}>
    {!metadata && !failure && <p role="status">{t('loading')}</p>}
    {metadata && <>
      <div><h3>{metadata.name}</h3><div>{metadata.format} · {(metadata.bytes / 1048576).toFixed(2)} MiB</div></div>
      {!!metadata.layers.length && <>
        <label>{t('layersShown')} {metadata.layers.length}/{metadata.totalLayers}{' '}
          <select value={layer} onChange={event => { setLayer(Number(event.target.value)); setOffset(0); setWindow(null) }}>
            {metadata.layers.map((item, i) => <option key={i} value={i}>{item.name}</option>)}
          </select>
        </label>
        {selected && <div data-testid="gis-layer-summary">
          {selected.crs || t('unknownCount')} · {selected.geometry} · {selected.featureCount?.toLocaleString() ?? t('unknownCount')}
        </div>}
      </>}
      {metadata.raster && <>
        <div data-testid="gis-raster-overview">{metadata.raster.width} × {metadata.raster.height}
          {' · '}{metadata.raster.crs || t('unknownCount')}
          {metadata.raster.resolution && <> · {metadata.raster.resolution.map(value => Number(value.toPrecision(6))).join(' × ')}</>}
        </div>
        <label>{t('band')} ({metadata.raster.bands}){' '}
          <select value={band} onChange={event => setBand(Number(event.target.value))}>
            {Array.from({ length: Math.min(256, metadata.raster.bands) }, (_, i) => <option key={i} value={i+1}>{i+1}</option>)}
          </select>
        </label>
      </>}
      {loading && <p role="status">{t('loading')}</p>}
      {vector && <>
        <div><small>{t('sample')}</small>{window && <button disabled={loading} onClick={() => setWindow(null)}>{t('fullExtent')}</button>}</div>
        {map ? <MapView key={JSON.stringify(bounds)} result={map} comparison={null} t={t}
          onLoadWindow={next => { if (!loading) setWindow(next) }} /> : <p>{t('emptyView')}</p>}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <strong>{t('rows')}</strong>
          <span>{t('page')} {vector.rows.length ? vector.offset+1 : 0}–{vector.offset+vector.rows.length}</span>
          <button disabled={loading || !offset} onClick={() => setOffset(offset-25)}>{t('previous')}</button>
          <button disabled={loading || !vector.more} onClick={() => setOffset(offset+25)}>{t('next')}</button>
        </div>
        {vector.totalFields > vector.fields.length && <small>{t('fieldsShown')} {vector.fields.length}/{vector.totalFields}</small>}
        <div style={{ overflow: 'auto', maxHeight: 320 }}>
          <table data-testid="gis-attribute-table" style={{ borderSpacing: '12px 6px', whiteSpace: 'nowrap', textAlign: 'left' }}>
            <thead><tr><th scope="col">FID</th>{vector.fields.map((field, i) => <th key={i} scope="col" title={field.type}>{field.name}</th>)}</tr></thead>
            <tbody>{vector.rows.map(row => <tr key={row.id}><td>{row.id}</td>
              {row.values.map((value, i) => <td key={i}>{value === null ? '—' : String(value)}</td>)}</tr>)}</tbody>
          </table>
        </div>
      </>}
      {raster && <>
        <small>{t('rasterSample')}</small>
        <img data-testid="gis-band-preview" src={raster.image} alt={t('alt')} style={{ width: '100%', height: 'auto' }} />
        <div>{raster.sampledWidth} × {raster.sampledHeight} · {raster.dataType} · NoData {raster.noData ?? '—'}
          {raster.range && <> · {raster.range.join(' … ')}</>}
        </div>
      </>}
    </>}
    {failure && <p role="alert">{error} ({failure}){' '}
      <button onClick={() => {
        if (!metadata || failure === 'CHANGED') setRefresh(value => value + 1)
        else setRetry(value => value + 1)
      }}>{t('retry')}</button>
    </p>}
  </div>
}
