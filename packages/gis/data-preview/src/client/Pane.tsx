/** Static thumbnail pane; each navigation owns and cancels its request. */
import { useEffect, useRef, useState } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { parseFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PreviewResult } from '../types.ts'
import { zh, type GisKey } from './locales.ts'
import { MapView } from './MapView.tsx'
import { DatasetPane, type InspectDataset } from './DatasetPane.tsx'
import { readWithBusyRetry } from './read-preview.ts'

const progressive = /\.(gpkg|geojson|fgb|tiff?)$/i
const fallback = new Set(['TOO_LARGE', 'FEATURE_LIMIT', 'VERTEX_LIMIT', 'LAYER_LIMIT', 'MIXED_CRS', 'PIXEL_LIMIT', 'BAND_LIMIT', 'EMPTY_GEOMETRY'])
export type ReadPreview = (sessionId: SessionId, path: string, signal: AbortSignal) => Promise<PreviewResult>
type PaneProps = PropsRuntime<'sidebar.right.pane.tab'> & { t: (key: GisKey) => string; read: ReadPreview; inspect: InspectDataset }
type PreviewTab = ReturnType<PaneProps['useTabInfo']>['tab']

/** @param props - native tab hooks, localized copy, and request callbacks. @returns the selected file preview. */
export function Pane({ useTabInfo, t, read, inspect }: PaneProps) {
  const { tab } = useTabInfo()
  return <PreviewPane key={tab.navigation.address} tab={tab} t={t} read={read} inspect={inspect} />
}

function PreviewPane({ tab, t, read, inspect }: Pick<PaneProps, 't' | 'read' | 'inspect'> & { tab: PreviewTab }) {
  const [result, setResult] = useState<PreviewResult | null>(null)
  const [revision, setRevision] = useState(0)
  const current = parseFileAddress(tab.navigation.address)
  const [expandedAddress, setExpandedAddress] = useState('')
  const dataset = current?.scope === 'session' && progressive.test(current.path)
  const detail = dataset && (expandedAddress === tab.navigation.address || /\.(geojson|fgb)$/i.test(current.path)
    || result?.ok === false && fallback.has(result.code))
  const [comparePath, setComparePath] = useState('')
  const [compare, setCompare] = useState<PreviewResult | null>(null)
  const [compareError, setCompareError] = useState('')
  const comparisonRequest = useRef<AbortController | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, tab.signal])
    let active = true
    setResult(null)
    setCompare(null); setCompareError('')
    comparisonRequest.current?.abort()
    const file = parseFileAddress(tab.navigation.address)
    if (/\.(geojson|fgb)$/i.test(file?.path ?? '')) return
    if (file?.scope !== 'session') { setResult({ ok: false, code: 'FORMAT' }); return }
    void readWithBusyRetry(() => read(file.sessionId as SessionId, file.path, signal), signal).then(reply => {
      if (active && !signal.aborted) setResult(reply)
    })
    return () => { active = false; controller.abort(); comparisonRequest.current?.abort() }
  }, [tab.navigation.address, tab.navigation.revision, tab.signal, revision, read])
  const value = result?.ok ? result.value : null
  const file = value && parseFileAddress(tab.navigation.address)
  const applyCompare = async () => {
    if (!file || file.scope !== 'session' || !value?.map || !comparePath.trim()) return
    comparisonRequest.current?.abort()
    const controller = new AbortController()
    comparisonRequest.current = controller
    setCompare(null)
    setCompareError('')
    const signal = AbortSignal.any([controller.signal, tab.signal])
    try {
      const reply = await read(file.sessionId as SessionId, comparePath.trim(), signal)
      if (signal.aborted) return
      if (!reply.ok) { setCompareError(reply.code); setCompare(null); return }
      if (reply.value.format !== 'GPKG' || !reply.value.map || reply.value.map.crs !== value.map.crs) { setCompareError('CRS_MISMATCH'); setCompare(null); return }
      setCompare(reply); setCompareError('')
    } catch { if (!signal.aborted) setCompareError('READ_FAILED') }
    finally { controller.abort() }
  }
  return <section data-testid="gis-preview" style={{ padding: 16, overflow: 'auto', height: '100%', overflowWrap: 'anywhere' }}>
    <header style={{ display: 'flex', gap: 12, justifyContent: 'space-between' }}><strong>{t('title')}</strong><button onClick={() =>{  tab.actions.close() }}>{t('close')}</button></header>
    {detail && current?.scope === 'session' ? <DatasetPane key={tab.navigation.address}
      sessionId={current.sessionId as SessionId} path={current.path} signal={tab.signal} inspect={inspect} t={t} /> : <>
    {!result && <p role="status">{t('loading')}</p>}
    {result && !result.ok && <div role="alert"><p>{t('failed')}: {t(result.code in zh ? result.code as GisKey : 'READ_FAILED')} ({result.code})</p><button onClick={() =>{  setRevision(x => x + 1) }}>{t('retry')}</button></div>}
    {value && <>
      {dataset && <button onClick={() => setExpandedAddress(tab.navigation.address)}>{t('datasetView')}</button>}
      <p role="status">{t('success')}</p><p>{t('science')}</p><h3>{value.name}</h3>
      <img data-testid="gis-thumbnail" src={value.image} alt={t('alt')} onError={() =>{  setResult({ ok: false, code: 'FORMAT' }) }} style={{ width: '100%', height: 'auto', objectFit: 'contain', borderRadius: 6 }} />
      {value.format === 'GPKG' && value.map && <><MapView key={compare?.ok ? compare.value.sha256 : value.sha256} result={value} comparison={compare?.ok ? compare.value : null} t={t} />
        <label>{t('comparePath')}<input data-testid="gis-compare-path" value={comparePath} onChange={event => setComparePath(event.target.value)} /></label><button data-testid="gis-compare-apply" onClick={() => void applyCompare()}>{t('compare')}</button>
        {compareError && <p role="alert">{t(compareError in zh ? compareError as GisKey : 'READ_FAILED')}</p>}</>}
      <dl><dt>{t('format')}</dt><dd>{value.format}{value.dimensions ? ` · ${value.dimensions.join(' × ')}` : ''}</dd>
        {value.layers.map((layer, i) => <div key={i}><dt>{t('layer')}</dt><dd>{layer.name} / {layer.crs} / {layer.featureCount ?? t('unknown')}</dd></div>)}
        {value.format === 'GeoTIFF' && <><dt>{t('raster')}</dt><dd data-testid="gis-raster-metadata">
          {value.display} / {value.maskType} / {String(value.noData)} / {value.range?.join(' … ')} / {value.scienceStatus}
          <br />{value.bandCount} / {value.crs ?? t('unknown')} / {value.resolution?.join(' × ') ?? t('unknown')}
        </dd></>}
        <dt>{t('source')}</dt><dd>{t('session')}: {value.source.sessionId}<br />{t('call')}: {value.source.callId ?? t('unknown')}</dd>
        <dt>{t('path')}</dt><dd>{value.path}</dd>
        <dt>{t('hash')}</dt><dd>{value.sha256}</dd>
        <dt>{t('qc')}</dt><dd>{value.source.qc ?? t('unknown')}</dd>
      </dl><button onClick={() =>{  setRevision(x => x + 1) }}>{t('retry')}</button>
    </>}</>}
  </section>
}
