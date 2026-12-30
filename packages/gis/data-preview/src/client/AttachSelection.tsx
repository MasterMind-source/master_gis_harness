/** Present preview facts and add a selection only on explicit confirmation. */
import { useEffect, useRef, useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PreviewWindow, SelectionDetailReference, SelectionFailure, SelectionIntent } from '../types.ts'
import type { AttachSelection } from './attach-selection.ts'
import type { GisKey } from './locales.ts'
import css from './GisPreview.module.css'

export type { AttachSelection } from './attach-selection.ts'

type Translate = (key: GisKey) => string

type SelectionDetails = {
  layer?: string | undefined
  /** Coordinate reference system of the attachment facts. */
  crs?: string | undefined
  bounds?: PreviewWindow | null | undefined
}

const errorCopy: Record<SelectionFailure, GisKey> = {
  EXPIRED: 'selectionExpired',
  STALE: 'selectionStale',
  SESSION_DENIED: 'selectionSessionDenied',
  INVALID_GEOMETRY: 'selectionInvalidGeometry',
  UNAVAILABLE: 'attachFailed',
}

const sources = { vector: 'selectionMap', raster: 'selectionMap', pick: 'selection3d', qgis: 'selectionQgis' } as const
const suggestions = {
  vector: ['selectionNearby', 'selectionBuffer'],
  raster: ['selectionRasterStats', 'selectionRasterOverlay'],
  pick: ['selectionElevation', 'selectionProfile'],
  qgis: ['selectionAttributes', 'selectionBuffer'],
} as const

function describe(intent: SelectionIntent, bounds: SelectionDetails['bounds'], t: Translate): string {
  if (intent.kind === 'pick') {
    const xyz = intent.pickXyz.map(value => value.toFixed(3)).join(', ')
    return t('selectionPoint').replace('{xyz}', xyz)
  }
  if (intent.kind === 'raster') {
    if (!bounds) return t('selectionRaster')
    const point = (x: number, y: number) => `(${x}, ${y})`
    return t('selectionExtent').replace('{min}', point(bounds.west, bounds.south)).replace('{max}', point(bounds.east, bounds.north))
  }
  const count = intent.kind === 'vector' ? intent.fids.length : (intent.fids?.length ?? 1)
  return t(count === 1 ? 'selectionOneFeature' : 'selectionFeatures').replace('{count}', String(count))
}

function remainingTime(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function secondsUntil(expiresAt: number): number {
  return Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000))
}

/** @param props - Current preview intent, display metadata and user actions.
 * @returns Selection details, example prompts, and the draft attachment controls.
 */
export function SelectionButton({ sessionId, intent, details, attach, label, signal, onReselect, t }: {
  sessionId: SessionId
  intent: SelectionIntent
  details?: SelectionDetails | undefined
  attach: AttachSelection
  label: string
  signal: AbortSignal
  onReselect: () => void
  t: Translate
}) {
  const [result, setResult] = useState<Awaited<ReturnType<AttachSelection>> | null>(null)
  const [conflict, setConflict] = useState<string>()
  const [nextPage, setNextPage] = useState<SelectionDetailReference>()
  const [busy, setBusy] = useState(false)
  const [seconds, setSeconds] = useState(0)
  const operation = useRef<AbortController | null>(null)
  const expiresAt = result?.ok ? result.expiresAt : undefined
  const expired = result?.ok ? seconds === 0 : result?.code === 'EXPIRED'

  useEffect(() => () => operation.current?.abort(), [signal])
  useEffect(() => {
    if (expiresAt === undefined) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = () => {
      const remaining = secondsUntil(expiresAt)
      setSeconds(remaining)
      if (remaining > 0) {
        const delay = expiresAt - Date.now() - (remaining - 1) * 1000
        timer = setTimeout(tick, Math.max(0, delay))
      }
    }
    tick()
    return () => { clearTimeout(timer) }
  }, [expiresAt])

  const attachDraft = async (detail?: SelectionDetailReference, suggestion?: GisKey) => {
    if (operation.current || signal.aborted || (!detail && expired)) return
    if (!detail && expiresAt !== undefined && expiresAt <= Date.now()) {
      setSeconds(0)
      return
    }
    const controller = new AbortController()
    operation.current = controller
    setConflict(undefined)
    setBusy(true)
    const owned = AbortSignal.any([signal, controller.signal])
    try {
      const request = detail && intent.kind === 'vector' ? { ...intent, detail } : intent
      const pageLabel = detail ? label + ' · ' + t('selectionDetailsFrom').replace('{start}', String(detail.offset + 1)) : label
      const text = suggestion && [
        t(suggestion),
        t(sources[intent.kind]) + ' · ' + describe(intent, details?.bounds, t),
        details?.crs && t('selectionCrs').replace('{crs}', () => details.crs ?? ''),
      ].filter(Boolean).join('\n')
      const reply = text
        ? await attach(sessionId, request, pageLabel, owned, { text, ...(result?.ok && { previous: result }) })
        : await attach(sessionId, request, pageLabel, owned)
      if (owned.aborted) return
      if (!reply.ok && reply.code === 'DRAFT_CHANGED') {
        setConflict(reply.message)
        return
      }
      if (reply.ok) {
        setSeconds(secondsUntil(reply.expiresAt))
        setNextPage(reply.detailReference)
      }
      setResult(reply)
    } catch (_operationError) {
      if (!owned.aborted) setResult({ ok: false, code: 'UNAVAILABLE' })
    } finally {
      operation.current = null
      if (!owned.aborted) setBusy(false)
    }
  }

  return <section className={css.card} aria-label={t('selectionSummary')}>
    <div>{t(sources[intent.kind])} · {describe(intent, details?.bounds, t)}</div>
    {(details?.layer || details?.crs) && <div className={css.controlRow}>
      {details.layer && <span>{t('selectionLayer').replace('{layer}', () => details.layer ?? '')}</span>}
      {details.crs && <span>{t('selectionCrs').replace('{crs}', () => details.crs ?? '')}</span>}
    </div>}
    {!expired && <details>
      <summary>{t('selectionSuggestions')}</summary>
      <ul className={css.selectionPrompts}>
        {suggestions[intent.kind].map(key => <li key={key}>
          <button type="button" className={css.btn} disabled={busy}
            onClick={() => void attachDraft(undefined, key)}>{t(key)}</button>
        </li>)}
      </ul>
    </details>}
    <div className={css.controlRow}>
      {expired
        ? <button type="button" className={css.btn} onClick={onReselect}>{t('selectionReselect')}</button>
        : <button type="button" data-testid="gis-attach-selection" className={css.btn}
          disabled={busy} onClick={() => void attachDraft()}>{t('attachSelection')}</button>}
      {intent.kind === 'vector' && nextPage && <button type="button" className={css.btn} disabled={busy}
        onClick={() => void attachDraft(nextPage)}>{t('selectionDetailsFrom').replace('{start}', String(nextPage.offset + 1))}</button>}
      {expired && <span role="alert">{t(result?.ok ? 'selectionDraftExpired' : 'selectionExpired')}</span>}
      {!expired && result?.ok && <>
        <span role="status">{t('attached')}</span>
        <span>{t('selectionExpiresIn').replace('{time}', remainingTime(seconds))}</span>
      </>}
      {!expired && conflict && <span role="alert">{conflict}</span>}
      {!expired && !conflict && result && !result.ok && result.code !== 'DRAFT_CHANGED' && <span role="alert">{t(errorCopy[result.code])}</span>}
    </div>
  </section>
}
