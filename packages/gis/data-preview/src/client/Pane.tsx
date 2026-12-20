/** GIS Workbench sidebar pane routing vector/raster datasets, static images, and authorized 3D sandbox viewers. */
import { useEffect, useMemo, useState } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { parseFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PreviewResult } from '../types.ts'
import { zh, type GisKey } from './locales.ts'
import { DatasetPane, type InspectDataset } from './DatasetPane.tsx'
import type { AttachSelection } from './AttachSelection.tsx'
import { QgisPane, type FetchQgis, type InteractQgis, type ManageQgis } from './QgisPane.tsx'
import { Viewer3DPane, type FetchViewer3D } from './Viewer3DPane.tsx'
import { readWithBusyRetry } from './read-preview.ts'
import css from './GisPreview.module.css'

const datasetFormat = /\.(gpkg|geojson|fgb|tiff?)$/i
const viewer3dPattern = /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/viewer\.html$/u

export type ReadPreview = (sessionId: SessionId, path: string, signal: AbortSignal) => Promise<PreviewResult>

type HostTab = ReturnType<PropsRuntime<'sidebar.right.pane.tab'>['useTabInfo']>['tab']
type PreviewTab = Pick<HostTab, 'signal'> & {
  navigation: Pick<HostTab['navigation'], 'address' | 'revision'>
  actions: Pick<HostTab['actions'], 'close'>
}

type PaneProps = {
  useTabInfo: () => { tab: PreviewTab }
  t: (key: GisKey) => string
  read: ReadPreview
  inspect: InspectDataset
  attach: AttachSelection
  viewer3d: FetchViewer3D
  qgis: FetchQgis
  qgisInteract?: InteractQgis | undefined
  qgisProject?: ManageQgis | undefined
}

function stripAddressQuery(address: string): string {
  return address.split(/[?#]/u)[0] ?? address
}

/** @param props - native tab hooks, localized copy, and authenticated remote callbacks. @returns the selected GIS workbench pane. */
export function Pane({ useTabInfo, t, read, inspect, viewer3d, qgis, qgisInteract, qgisProject, attach }: PaneProps) {
  const { tab } = useTabInfo()
  return <PreviewPane key={tab.navigation.address} tab={tab} t={t} read={read} inspect={inspect}
    viewer3d={viewer3d} qgis={qgis} qgisInteract={qgisInteract} qgisProject={qgisProject} attach={attach} />
}

function PreviewPane({
  tab,
  t,
  read,
  inspect,
  viewer3d,
  qgis,
  qgisInteract,
  qgisProject,
  attach,
}: Omit<PaneProps, 'useTabInfo'> & { tab: PreviewTab }) {
  const [result, setResult] = useState<PreviewResult | null>(null)
  const [revision, setRevision] = useState(0)
  const address = tab.navigation.address
  const current = useMemo(() => parseFileAddress(stripAddressQuery(address)), [address])
  const isSession = current?.scope === 'session'
  const isViewer3d = isSession && viewer3dPattern.test(current.path)
  const isQgis = isSession && /\.qg[zs]$/iu.test(current.path)
  const isDataset = isSession && datasetFormat.test(current.path)

  useEffect(() => {
    if (isViewer3d || isDataset || isQgis) return
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, tab.signal])
    let active = true
    setResult(null)
    if (!isSession) {
      setResult({ ok: false, code: 'FORMAT' })
      return () => { active = false; controller.abort() }
    }
    void readWithBusyRetry(() => read(current.sessionId as SessionId, current.path, signal), signal).then((reply) => {
      if (active && !signal.aborted) setResult(reply)
    })
    return () => { active = false; controller.abort() }
  }, [address, tab.navigation.revision, tab.signal, revision, read, isViewer3d, isDataset, isQgis, isSession, current])

  const value = result?.ok ? result.value : null
  const verified = Boolean(value && value.scienceStatus === 'VERIFIED' && value.source.verified)

  return (
    <section data-testid="gis-preview" className={css.root}>
      <header className={css.topBar}>
        <strong className={css.topTitle}>{t('title')}</strong>
        <button type="button" className={css.btn} onClick={() => { tab.actions.close() }}>{t('close')}</button>
      </header>

      {isQgis ? (
        <QgisPane key={tab.navigation.revision} sessionId={current.sessionId as SessionId} path={current.path}
          signal={tab.signal} fetchFrame={qgis} interact={qgisInteract} manage={qgisProject} attach={attach} t={t} />
      ) : isViewer3d ? (
        <Viewer3DPane
          key={tab.navigation.address}
          sessionId={current.sessionId as SessionId}
          artifactRef={current.path}
          address={tab.navigation.address}
          attach={attach}
          signal={tab.signal}
          fetchViewer3d={viewer3d}
          t={t}
        />
      ) : isDataset ? (
        <DatasetPane
          key={tab.navigation.address}
          sessionId={current.sessionId as SessionId}
          path={current.path}
          attach={attach}
          signal={tab.signal}
          inspect={inspect}
          t={t}
        />
      ) : (
        <div className={`${css.card} ${css.body}`}>
          {!result && <p role="status" className={css.muted}>{t('loading')}</p>}
          {result && !result.ok && (
            <div className={css.alert} role="alert">
              <span>{t('failed')}: {t(Object.hasOwn(zh, result.code) ? result.code as GisKey : 'READ_FAILED')} ({result.code})</span>
              <button type="button" className={css.btn} onClick={() => { setRevision(x => x + 1) }}>{t('retry')}</button>
            </div>
          )}
          {value && (
            <>
              <div className={css.headerBlock}>
                <div className={css.headerTitleRow}>
                  <h3 className={css.fileName}>{value.name}</h3>
                  <div className={css.badgeRow}>
                    <span className={css.badge}>{value.format}{value.dimensions ? ` · ${value.dimensions.join(' × ')}` : ''}</span>
                    <span className={`${css.badge} ${verified ? css.badgeVerified : css.badgeUnknown}`} data-testid="gis-science-badge">
                      {verified ? t('scienceVerified') : t('scienceUnknown')}
                    </span>
                  </div>
                </div>
                <details className={css.evidenceDetails}>
                  <summary className={css.evidenceSummary}>{t('evidenceDrawer')}</summary>
                  <dl className={css.evidenceGrid}>
                    <div><dt>{t('session')}</dt><dd>{value.source.sessionId}</dd></div>
                    <div><dt>{t('call')}</dt><dd>{value.source.callId ?? t('unknown')}</dd></div>
                    <div><dt>{t('path')}</dt><dd>{value.path}</dd></div>
                    <div><dt>{t('hash')}</dt><dd>{value.sha256}</dd></div>
                    <div><dt>{t('qc')}</dt><dd>{value.source.qc ?? t('unknown')}</dd></div>
                  </dl>
                </details>
              </div>
              <div className={css.rasterStage}>
                <img
                  data-testid="gis-thumbnail"
                  src={value.image}
                  alt={t('alt')}
                  onError={() => { setResult({ ok: false, code: 'FORMAT' }) }}
                  className={css.rasterImg}
                />
              </div>
            </>
          )}
        </div>
      )}
    </section>
  )
}
