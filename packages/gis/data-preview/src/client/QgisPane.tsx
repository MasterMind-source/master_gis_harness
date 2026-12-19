/** A Session sidebar shows only the open Studio project's current offscreen frame. */
import { useEffect, useRef, useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { QgisFrame, QgisFrameResult, QgisPixel } from '../types.ts'
import { SelectionButton, type AttachSelection } from './AttachSelection.tsx'
import type { GisKey } from './locales.ts'
import { nextLoad, prepareQgisViewer, verifiedQgisPick, verifiedQgisPixel, type ViewerLoad } from './viewer-channel.ts'
import css from './GisPreview.module.css'

/** Read a Studio frame or request a new hit at a pixel of that frame. */
export type FetchQgis = (sessionId: SessionId, path: string, pixel: QgisPixel | null, signal: AbortSignal) => Promise<QgisFrameResult>

type Display = ReturnType<typeof prepareQgisViewer> & { frame: QgisFrame }

/** @param props - Authorized tab and callbacks for reading and attaching a selection.
 * @returns An isolated map and a user-controlled attachment action.
 */
export function QgisPane({ sessionId, path, signal, fetchFrame, attach, t }: {
  sessionId: SessionId
  path: string
  signal: AbortSignal
  fetchFrame: FetchQgis
  attach: AttachSelection
  t: (key: GisKey) => string
}) {
  const frame = useRef<HTMLIFrameElement>(null)
  const load = useRef<ViewerLoad | null>(null)
  const [request, setRequest] = useState<{ pixel: QgisPixel | null }>({ pixel: null })
  const [viewer, setViewer] = useState<Display | null>()
  const [intent, setIntent] = useState<ReturnType<typeof verifiedQgisPick>>(null)

  useEffect(() => {
    const controller = new AbortController()
    const owned = AbortSignal.any([controller.signal, signal])
    load.current = null
    setIntent(null)
    setViewer(undefined)
    void fetchFrame(sessionId, path, request.pixel, owned).then((reply) => {
      if (owned.aborted) return
      setViewer(reply.ok ? { ...prepareQgisViewer(sessionId, path, reply.frame), frame: reply.frame } : null)
    }).catch(() => { if (!owned.aborted) setViewer(null) })
    return () => { controller.abort() }
  }, [fetchFrame, path, request, sessionId, signal])

  useEffect(() => {
    if (!viewer) return
    const receive = (event: MessageEvent<unknown>) => {
      const current = load.current
      const source = frame.current?.contentWindow ?? null
      if (signal.aborted || !current || current.proof !== viewer.grant.proof) return
      const pixel = verifiedQgisPixel(event, source, current, viewer.frame)
      if (pixel) {
        load.current = null
        setRequest({ pixel })
        return
      }
      const pick = verifiedQgisPick(event, source, current, viewer.frame)
      if (pick) setIntent(pick)
    }
    window.addEventListener('message', receive)
    return () => { window.removeEventListener('message', receive) }
  }, [viewer, signal])

  const boot = () => {
    setIntent(null)
    const target = frame.current?.contentWindow
    if (!target || !viewer || signal.aborted) return
    const current = nextLoad(viewer.grant, (load.current?.loadGeneration ?? 0) + 1)
    load.current = current
    target.postMessage({ type: 'gis-boot', challenge: current.challenge, loadGeneration: current.loadGeneration }, '*')
  }
  return <div className={css.body}>
    {viewer === undefined && <p role="status">{t('loading')}</p>}
    {viewer === null && <div role="alert" className={css.alert}>
      {t('qgisUnavailable')}
      <button type="button" className={css.btn} onClick={() => { setRequest({ pixel: null }) }}>{t('retry')}</button>
    </div>}
    {viewer && <iframe sandbox="allow-scripts" referrerPolicy="no-referrer" className={css.sandboxFrame}
      ref={frame} onLoad={boot} title={t('map')} srcDoc={viewer.html} />}
    {intent && <div>{intent.layerId} / {intent.fid}
      <SelectionButton {...{ sessionId, attach, signal, t, intent }} label={intent.layerId + ' / ' + String(intent.fid)} />
    </div>}
  </div>
}
