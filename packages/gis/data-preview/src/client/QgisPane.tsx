/** Session sidebar for the open Studio project and its current offscreen frame. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { QgisFrame, QgisFrameResult, QgisPixel } from '../types.ts'
import type { QgisFrameKey, QgisInteraction, QgisInteractionResult } from '../qgis-interaction.ts'
import type { QgisProject, QgisProjectError, QgisProjectRequest, QgisProjectResult } from '../qgis-project.ts'
import { SelectionButton, type AttachSelection } from './AttachSelection.tsx'
import { QgisLayerControls, type EditQgisLayer } from './QgisLayerControls.tsx'
import { QgisLayoutControls } from './QgisLayoutControls.tsx'
import {
  projectGuard, QgisExtentFields, QgisProjectControls, readQgisExtent, type ChangeQgisProject, type RequestQgisProject,
} from './QgisProjectControls.tsx'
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

/** Read or change the active Mode B project in the authorized Session. */
export type ManageQgis = (sessionId: SessionId, request: QgisProjectRequest, signal: AbortSignal) => Promise<QgisProjectResult>

type Display = ReturnType<typeof prepareQgisViewer> & { frame: QgisFrame }
type ProjectReply = Extract<QgisProjectResult, { ok: true; kind: 'project' }>
type ProjectList = Extract<QgisProjectResult, { ok: true; kind: 'projects' }>

const projectNotice: Record<QgisProjectError, GisKey> = {
  INVALID_INPUT: 'qgisProjectRefused',
  INVALID_EXPRESSION: 'qgisProjectRefused',
  STALE: 'qgisStaleFrame',
  DRAFT_PENDING: 'qgisDraftPending',
  UNAVAILABLE: 'qgisEditUnavailable',
  DRAFT_STALE: 'qgisDraftStale',
  BUSY: 'qgisProjectBusy',
  WRITE_UNKNOWN: 'qgisSaveUnknown',
  REFUSED: 'qgisProjectRefused',
  UNTRUSTED_WORKSPACE: 'qgisUntrustedWorkspace',
  NO_QGIS_PROJECT: 'qgisNoActiveProject',
  QGIS_VIEWER_UNAVAILABLE: 'qgisModeAFallback',
}

/** @param props - Authorized tab and callbacks for reading, editing and attaching a selection.
 * @returns An isolated map, layer controls and a user-controlled attachment action.
 */
export function QgisPane({ sessionId, path: filePath, signal, fetchFrame, interact, manage, attach, t }: {
  sessionId: SessionId
  path: string
  signal: AbortSignal
  fetchFrame: FetchQgis
  interact?: InteractQgis | undefined
  manage?: ManageQgis | undefined
  attach: AttachSelection
  t: (key: GisKey) => string
}) {
  const frame = useRef<HTMLIFrameElement>(null)
  const load = useRef<ViewerLoad | null>(null)
  const [request, setRequest] = useState<{ pixel: QgisPixel | null } | null>(manage ? null : { pixel: null })
  const [viewer, setViewer] = useState<Display | null>()
  const [intent, setIntent] = useState<ReturnType<typeof verifiedQgisPick>>(null)
  const [layerId, setLayerId] = useState('')
  const [editing, setEditing] = useState(false)
  const [notice, setNotice] = useState<GisKey | null>(null)
  const [spatialRejected, setSpatialRejected] = useState(false)
  const [project, setProject] = useState<QgisProject | null>()
  const projectIdentity = useRef('')
  const [projects, setProjects] = useState<ProjectList | null>()
  const [projectListNotice, setProjectListNotice] = useState<GisKey | null>(null)
  const [statusAttempt, setStatusAttempt] = useState(0)
  const [checkingProject, setCheckingProject] = useState(Boolean(manage))
  const [mapViewInvalid, setMapViewInvalid] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const path = project?.path ?? filePath
  const layers = viewer?.frame.interaction?.layers ?? project?.layers
  const layer = layers?.find(item => item.layerId === layerId)
    ?? layers?.find(item => item.kind === 'vector' && item.visible) ?? layers?.[0]

  useEffect(() => () => {
    pending.current?.abort()
    pending.current = null
  }, [sessionId, filePath, signal])

  useEffect(() => {
    if (!request) return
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

  const sendProject: RequestQgisProject = useCallback(async (command, lifetime) => {
    if (!manage || lifetime.aborted) return { ok: false, code: 'UNAVAILABLE' }
    try { return await manage(sessionId, command, lifetime) } catch (_requestError) {
      return { ok: false, code: 'UNAVAILABLE' }
    }
  }, [manage, sessionId])

  const acceptProject = useCallback((reply: ProjectReply) => {
    const next = reply.project
    const nextKey = next ? JSON.stringify([next.projectId, next.leaseGeneration, next.path]) : ''
    if (projectIdentity.current !== nextKey) setLayerId('')
    projectIdentity.current = nextKey
    load.current = null
    setIntent(null)
    setSpatialRejected(false)
    setMapViewInvalid(false)
    setRequest(null)
    setProject(next)
    setViewer(reply.frame && next ? { ...prepareQgisViewer(sessionId, next.path, reply.frame), frame: reply.frame } : null)
  }, [sessionId])

  useEffect(() => {
    if (!manage) return
    const controller = new AbortController()
    const owned = AbortSignal.any([controller.signal, signal])
    setCheckingProject(true)
    void sendProject({ action: 'status' }, owned).then((reply) => {
      if (owned.aborted) return
      setCheckingProject(false)
      if (reply.ok && reply.kind === 'project') {
        setNotice(null)
        acceptProject(reply)
      } else if (!reply.ok && (projectIdentity.current || reply.code === 'UNTRUSTED_WORKSPACE')) {
        setNotice(projectNotice[reply.code])
        if (reply.code === 'UNTRUSTED_WORKSPACE') {
          load.current = null
          setViewer(null)
        }
      } else {
        setRequest({ pixel: null })
      }
    })
    void sendProject({ action: 'list_projects' }, owned).then((reply) => {
      if (owned.aborted) return
      setProjects(reply.ok && reply.kind === 'projects' ? reply : null)
      setProjectListNotice(!reply.ok && reply.code === 'UNTRUSTED_WORKSPACE' ? projectNotice[reply.code] : null)
    })
    return () => { controller.abort() }
  }, [acceptProject, filePath, manage, sendProject, signal, statusAttempt])

  const changeProject: ChangeQgisProject = async (command) => {
    if (checkingProject || pending.current || notice || signal.aborted) return undefined
    const controller = new AbortController()
    const lifetime = AbortSignal.any([signal, controller.signal])
    pending.current = controller
    setEditing(true)
    try {
      const reply = await sendProject(command, lifetime)
      if (lifetime.aborted) return undefined
      if (reply.ok && reply.kind === 'project') {
        acceptProject(reply)
        if (command.action === 'render_map' && !reply.frame) setMapViewInvalid(true)
      } else if (!reply.ok && (reply.code !== 'INVALID_INPUT' || command.action !== 'update_layout_item')) {
        setIntent(null)
        setNotice(projectNotice[reply.code])
      }
      return reply
    } finally {
      if (pending.current === controller) {
        pending.current = null
        setEditing(false)
      }
    }
  }

  const send = useCallback(async ({ projectRevision, requestSeq }: QgisFrameKey, command: QgisInteraction,
    lifetime: AbortSignal): Promise<QgisInteractionResult> => {
    if (!interact || lifetime.aborted) return { ok: false, code: 'UNAVAILABLE' }
    return interact(sessionId, path, { projectRevision, requestSeq }, command, lifetime)
  }, [interact, path, sessionId])

  const apply: EditQgisLayer = useCallback(async (command) => {
    if (!viewer || checkingProject || notice || pending.current || signal.aborted) return undefined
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
      setProject(current => current && current.path === path ? { ...current, projectRevision: refreshed.projectRevision,
        dirty: refreshed.interaction?.dirty ?? current.dirty } : current)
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
  }, [checkingProject, notice, path, send, sessionId, signal, viewer])

  useEffect(() => {
    if (!viewer) return
    const spatialLayer = interact && layer?.kind === 'vector' && layer.visible ? layer : undefined
    const receive = (event: MessageEvent<unknown>) => {
      const current = load.current
      const source = frame.current?.contentWindow ?? null
      if (signal.aborted || checkingProject || notice || pending.current || !current || current.proof !== viewer.grant.proof) return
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
  }, [apply, checkingProject, interact, layer, notice, viewer, signal])

  const boot = () => {
    setIntent(null)
    const target = frame.current?.contentWindow
    if (!target || !viewer || signal.aborted) return
    const current = nextLoad(viewer.grant, (load.current?.loadGeneration ?? 0) + 1)
    load.current = current
    target.postMessage({ type: 'gis-boot', challenge: current.challenge, loadGeneration: current.loadGeneration }, '*')
  }
  const retry = () => {
    if (manage) setStatusAttempt(value => value + 1)
    else setRequest({ pixel: null })
  }
  const disabled = editing || checkingProject || Boolean(notice)
  return <div className={css.body}>
    {manage && <QgisProjectControls {...{ project, projects, disabled, t }} listNotice={projectListNotice} preferredPath={filePath}
      change={changeProject} reload={retry} />}
    {(checkingProject || viewer === undefined) && <p role="status" className={css.qgisStatus}>{t('loading')}</p>}
    {viewer === null && project === undefined && !notice && <div role="alert" className={css.alert}>
      {t('qgisUnavailable')}
      <button type="button" className={css.btn} onClick={retry}>{t('retry')}</button>
    </div>}
    {notice && <div role="alert" className={css.alert}>
      {t(notice)} <button type="button" className={css.btn} onClick={retry}>{t('retry')}</button>
    </div>}
    {layers && layer && <label className={css.fieldLabel}>{t('currentLayer')}
      <select className={css.select} value={layer.layerId} disabled={disabled}
        onChange={(event) => { setLayerId(event.currentTarget.value); setSpatialRejected(false) }}>
        {layers.map(item => <option key={item.layerId} value={item.layerId}>{item.name || item.layerId}</option>)}
      </select>
    </label>}
    {viewer && <iframe sandbox="allow-scripts" referrerPolicy="no-referrer" className={css.sandboxFrame}
      ref={frame} onLoad={boot} title={t('map')} srcDoc={viewer.html} />}
    {viewer === null && project && <details className={css.card}>
      <summary>{t('qgisMapView')}</summary>
      <form onSubmit={(event) => {
        event.preventDefault()
        const extent = readQgisExtent(new FormData(event.currentTarget))
        setMapViewInvalid(!extent)
        if (extent) void changeProject({ action: 'render_map', guard: projectGuard(project), extent })
      }}>
        <fieldset className={css.qgisFields} disabled={disabled}>
          <QgisExtentFields t={t} />
          <button type="submit" className={css.btn}>{t('qgisRenderMap')}</button>
        </fieldset>
        {mapViewInvalid && <div role="alert" className={css.alert}>{t('qgisInvalidMapView')}</div>}
      </form>
    </details>}
    {spatialRejected && <div role="alert" className={css.alert}>{t('qgisSelectionFailed')}</div>}
    {intent && !disabled && <SelectionButton key={JSON.stringify(intent)} {...{ sessionId, attach, signal, t, intent }}
      details={{ layer: layers?.find(item => item.layerId === intent.layerId)?.name }}
      onReselect={() => { setIntent(null) }} label={intent.layerId + ' / ' + String(intent.fid)} />}
    {interact && viewer && layer && <QgisLayerControls key={projectIdentity.current + '/' + layer.layerId}
      {...{ layer, signal, apply, t, disabled }} frame={viewer.frame} queryAttributes={send} reload={retry} />}
    {manage && project && <QgisLayoutControls key={projectIdentity.current} {...{ project, disabled, signal, t }}
      request={sendProject} change={changeProject} />}
  </div>
}
