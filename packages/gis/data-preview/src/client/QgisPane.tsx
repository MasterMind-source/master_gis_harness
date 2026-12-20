/** Session sidebar for the open Studio project and its current offscreen frame. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { QgisFrame, QgisFrameResult, QgisPixel } from '../types.ts'
import type { QgisFrameKey, QgisInteraction, QgisInteractionResult } from '../qgis-interaction.ts'
import { SelectionButton, type AttachSelection } from './AttachSelection.tsx'
import { QgisLayerControls, type EditQgisLayer } from './QgisLayerControls.tsx'
import type { GisKey } from './locales.ts'
import {
  nextLoad, prepareQgisViewer, verifiedQgisPick, verifiedQgisPixel, verifiedQgisSpatialTarget, type ViewerLoad,
} from './viewer-channel.ts'
import css from './GisPreview.module.css'

/** Read a Studio frame or request a new hit at a pixel of that frame. */
export type FetchQgis = (sessionId: SessionId, path: string, pixel: QgisPixel | null, signal: AbortSignal) => Promise<QgisFrameResult>

/** Send a Studio layer command tied to an authorized tab and display. */
export type InteractQgis = (sessionId: SessionId, path: string, frame: QgisFrameKey,
  command: QgisInteraction, signal: AbortSignal) => Promise<QgisInteractionResult>

type Display = ReturnType<typeof prepareQgisViewer> & { frame: QgisFrame }

/** @param props - Authorized tab and callbacks for reading, editing and attaching a selection.
 * @returns An isolated map, layer controls and a user-controlled attachment action.
 */
export function QgisPane({ sessionId, path, signal, fetchFrame, interact, attach, t }: {
  sessionId: SessionId
  path: string
  signal: AbortSignal
  fetchFrame: FetchQgis
  interact?: InteractQgis | undefined
  attach: AttachSelection
  t: (key: GisKey) => string
}) {
  const frame = useRef<HTMLIFrameElement>(null)
  const load = useRef<ViewerLoad | null>(null)
  const [request, setRequest] = useState<{ pixel: QgisPixel | null }>({ pixel: null })
  const [viewer, setViewer] = useState<Display | null>()
  const [intent, setIntent] = useState<ReturnType<typeof verifiedQgisPick>>(null)
  const [layerId, setLayerId] = useState('')
  const [editing, setEditing] = useState(false)
  const [notice, setNotice] = useState<GisKey | null>(null)
  const [spatialRejected, setSpatialRejected] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const layers = interact ? viewer?.frame.interaction?.layers : undefined
  const layer = layers?.find(item => item.layerId === layerId)
    ?? layers?.find(item => item.kind === 'vector' && item.visible) ?? layers?.[0]

  useEffect(() => () => {
    pending.current?.abort()
    pending.current = null
  }, [sessionId, path, signal])

  useEffect(() => {
    const controller = new AbortController()
    const owned = AbortSignal.any([controller.signal, signal])
    load.current = null
    setIntent(null)
    setNotice(null)
    setSpatialRejected(false)
    setViewer(undefined)
    void fetchFrame(sessionId, path, request.pixel, owned).then((reply) => {
      if (owned.aborted) return
      setViewer(reply.ok ? { ...prepareQgisViewer(sessionId, path, reply.frame), frame: reply.frame } : null)
    }).catch(() => { if (!owned.aborted) setViewer(null) })
    return () => { controller.abort() }
  }, [fetchFrame, path, request, sessionId, signal])

  const send = useCallback(async ({ projectRevision, requestSeq }: QgisFrameKey, command: QgisInteraction,
    lifetime: AbortSignal): Promise<QgisInteractionResult> => {
    if (!interact || lifetime.aborted) return { ok: false, code: 'UNAVAILABLE' }
    return interact(sessionId, path, { projectRevision, requestSeq }, command, lifetime)
  }, [interact, path, sessionId])

  const apply: EditQgisLayer = useCallback(async (command) => {
    if (!viewer || notice || pending.current || signal.aborted) return undefined
    const controller = new AbortController()
    const lifetime = AbortSignal.any([signal, controller.signal])
    pending.current = controller
    setEditing(true)
    setSpatialRejected(false)
    try {
      const reply = await send(viewer.frame, command, lifetime)
      if (lifetime.aborted) return undefined
      if (!reply.ok && (reply.code === 'STALE' || reply.code === 'UNAVAILABLE')) {
        setIntent(null)
        setNotice(reply.code === 'STALE' ? 'qgisStaleFrame' : 'qgisEditUnavailable')
      }
      if (!reply.ok) return reply
      load.current = null
      setIntent(null)
      if (!reply.frame) {
        setNotice('qgisRedrawFailed')
        return reply
      }
      let refreshed = reply.frame
      if (command.action === 'select_features' && 'point' in command && reply.result.action === 'select_features') {
        const fid = reply.result.selectedFids[0]
        const picked = refreshed.layers.find(item => item.layerId === command.layerId)
        if (picked && fid !== undefined) {
          refreshed = { ...refreshed, selection: { ...picked, fid, revision: refreshed.projectRevision } }
        }
      }
      setViewer({ ...prepareQgisViewer(sessionId, path, refreshed), frame: refreshed })
      return reply
    } catch (_requestError) {
      if (!lifetime.aborted) {
        setIntent(null)
        setNotice('qgisEditUnavailable')
      }
      return undefined
    } finally {
      if (pending.current === controller) {
        pending.current = null
        setEditing(false)
      }
    }
  }, [notice, path, send, sessionId, signal, viewer])

  useEffect(() => {
    if (!viewer) return
    const spatialLayer = layer?.kind === 'vector' && layer.visible ? layer : undefined
    const receive = (event: MessageEvent<unknown>) => {
      const current = load.current
      const source = frame.current?.contentWindow ?? null
      if (signal.aborted || notice || pending.current || !current || current.proof !== viewer.grant.proof) return
      if (spatialLayer) {
        const spatial = verifiedQgisSpatialTarget(event, source, current, viewer.frame)
        if (spatial) {
          void apply({ action: 'select_features', layerId: spatialLayer.layerId, mode: 'replace', ...spatial }).then((reply) => {
            if (reply && !reply.ok && reply.code === 'INVALID_INPUT') setSpatialRejected(true)
          })
          return
        }
      }
      const pixel = spatialLayer ? null : verifiedQgisPixel(event, source, current, viewer.frame)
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
  }, [apply, layer, notice, viewer, signal])

  const boot = () => {
    setIntent(null)
    const target = frame.current?.contentWindow
    if (!target || !viewer || signal.aborted) return
    const current = nextLoad(viewer.grant, (load.current?.loadGeneration ?? 0) + 1)
    load.current = current
    target.postMessage({ type: 'gis-boot', challenge: current.challenge, loadGeneration: current.loadGeneration }, '*')
  }
  const retry = () => { setRequest({ pixel: null }) }
  return <div className={css.body}>
    {viewer === undefined && <p role="status">{t('loading')}</p>}
    {viewer === null && <div role="alert" className={css.alert}>
      {t('qgisUnavailable')}
      <button type="button" className={css.btn} onClick={retry}>{t('retry')}</button>
    </div>}
    {notice && <div role="alert" className={css.alert}>
      {t(notice)} <button type="button" className={css.btn} onClick={retry}>{t('retry')}</button>
    </div>}
    {layers && layer && <label className={css.fieldLabel}>{t('currentLayer')}
      <select className={css.select} value={layer.layerId} disabled={editing || Boolean(notice)}
        onChange={(event) => { setLayerId(event.currentTarget.value); setSpatialRejected(false) }}>
        {layers.map(item => <option key={item.layerId} value={item.layerId}>{item.name || item.layerId}</option>)}
      </select>
    </label>}
    {viewer && <iframe sandbox="allow-scripts" referrerPolicy="no-referrer" className={css.sandboxFrame}
      ref={frame} onLoad={boot} title={t('map')} srcDoc={viewer.html} />}
    {spatialRejected && <div role="alert" className={css.alert}>{t('qgisSelectionFailed')}</div>}
    {intent && <div>{intent.layerId} / {intent.fid}
      <SelectionButton {...{ sessionId, attach, signal, t, intent }} label={intent.layerId + ' / ' + String(intent.fid)} />
    </div>}
    {viewer && layer && <QgisLayerControls key={layer.layerId} {...{ layer, signal, apply, t }}
      frame={viewer.frame} disabled={editing || Boolean(notice)} queryAttributes={send} reload={retry} />}
  </div>
}
