/** One-way presentation of a Session's isolated QGIS desktop. */
import { useEffect, useRef, useState } from 'react'
import type { ComputerUseDesktop, QgisTicket } from '../types.ts'
import type { GisKey } from './locales.ts'
import css from './GisPreview.module.css'

/** Metadata for the displayed PNG. The timestamp is Unix milliseconds and the digest is lowercase hex SHA-256. */
export interface QgisModeAFrame {
  seq: number
  width: number
  height: number
  timestamp: number
  frameDigest: string
}

type DesktopAction = 'mode_a_start' | 'mode_a_ticket' | 'mode_a_stop'
type DesktopReply = { ok: true; ticket?: QgisTicket }
  | { ok: false; code?: 'ISOLATION_UNAVAILABLE' | 'MISSING_HELPERS' | 'TICKET_EXPIRED' | 'BUSY' | 'REVOKED' | 'STOP_UNKNOWN' }

/** Session-scoped commands over the authenticated Remote, with the exact desktop generation. */
export type RequestQgisModeA = (action: DesktopAction, desktop: ComputerUseDesktop, signal: AbortSignal) => Promise<DesktopReply>

/** Props for one desktop generation. An aborted tab lifetime disconnects its viewer. */
export interface QgisModeAViewerProps {
  desktop: ComputerUseDesktop
  request: RequestQgisModeA
  signal: AbortSignal
  t: (key: GisKey) => string
  /** Receives metadata after the current frame loads in the display. */
  onFrame?: (frame: QgisModeAFrame) => void
}

const headerBytes = 56
const pngSignature = 0x89504e470d0a1a0an
const frameMagic = 0x51474631
const ihdr = 0x49484452

/** @param data - One binary WebSocket message in QGF1 format.
 * @param previousSeq - Most recently accepted sequence for the same desktop generation.
 * @returns A PNG and its metadata, or undefined for invalid or out-of-order messages.
 */
export function parseQgisModeAFrame(data: unknown, previousSeq: number):
{ frame: QgisModeAFrame; png: Uint8Array<ArrayBuffer> } | undefined {
  if (!(data instanceof ArrayBuffer) || data.byteLength < headerBytes + 33) return
  const header = new DataView(data)
  if (header.getUint32(0) !== frameMagic) return
  const seq = header.getUint32(4)
  const width = header.getUint32(8)
  const height = header.getUint32(12)
  const timestamp = Number(header.getBigUint64(16))
  if (seq <= previousSeq || width === 0 || height === 0 || width * height > 4_194_304
    || !Number.isSafeInteger(timestamp) || timestamp <= 0) return

  const png = new Uint8Array(data, headerBytes)
  const image = new DataView(data, headerBytes)
  if (image.getBigUint64(0) !== pngSignature || image.getUint32(8) !== 13 || image.getUint32(12) !== ihdr
    || image.getUint32(16) !== width || image.getUint32(20) !== height) return

  const frameDigest = Array.from(new Uint8Array(data, 24, 32), byte => byte.toString(16).padStart(2, '0')).join('')
  return { frame: { seq, width, height, timestamp, frameDigest }, png }
}

type Connection = 'modeAIdle' | 'modeAStarting' | 'modeAConnecting' | 'modeALive' | 'modeAStopping'
  | 'modeADisconnected' | 'modeAStopped'
type Display = { frame: QgisModeAFrame; url: string }
type Attempt = { controller: AbortController; socket?: WebSocket; url?: string; timer?: ReturnType<typeof setTimeout> }

const notices: Record<NonNullable<Extract<DesktopReply, { ok: false }>['code']>, GisKey> = {
  ISOLATION_UNAVAILABLE: 'modeAIsolationUnavailable',
  MISSING_HELPERS: 'modeAMissingHelpers',
  TICKET_EXPIRED: 'modeATicketExpired',
  BUSY: 'modeAOtherTab',
  REVOKED: 'modeARevoked',
  STOP_UNKNOWN: 'modeAStopUnknown',
}

function release(attempt: Attempt | null) {
  if (!attempt) return
  attempt.controller.abort()
  clearTimeout(attempt.timer)
  if (attempt.socket) {
    attempt.socket.onopen = attempt.socket.onmessage = attempt.socket.onclose = null
    attempt.socket.close()
  }
  if (attempt.url) URL.revokeObjectURL(attempt.url)
}

function viewerSocket(ticket: QgisTicket) {
  const url = new URL(ticket.url, location.origin)
  if (ticket.backend !== 'xpra' || url.origin !== location.origin || url.username || url.password || url.hash
    || url.pathname !== '/api/gis/qgis-studio/desktop' || ticket.protocols.length !== 2
    || ticket.protocols[0] !== 'binary' || !/^qgis\.[A-Za-z0-9_-]+$/u.test(ticket.protocols[1] ?? '')) {
    throw new Error('Invalid Mode A ticket')
  }
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  const socket = new WebSocket(url, ticket.protocols)
  socket.binaryType = 'arraybuffer'
  return socket
}

/** @param props - Authenticated desktop commands, display locale and tab lifetime.
 * @returns The read-only display and its connection controls.
 */
export function QgisModeAViewer(props: QgisModeAViewerProps) {
  const { projectId, desktopGeneration } = props.desktop
  return <DesktopViewer key={JSON.stringify([projectId, desktopGeneration])} {...props} />
}

function DesktopViewer({ desktop, request, signal, t, onFrame }: QgisModeAViewerProps) {
  const active = useRef<Attempt | null>(null)
  const lastSeq = useRef(0)
  const [connection, setConnection] = useState<Connection>('modeAIdle')
  const [display, setDisplay] = useState<Display | null>(null)
  const [notice, setNotice] = useState<GisKey | null>(null)

  useEffect(() => {
    const dispose = () => {
      const attempt = active.current
      active.current = null
      release(attempt)
    }
    const disconnect = () => {
      dispose()
      setDisplay(null)
      setConnection('modeADisconnected')
    }
    signal.addEventListener('abort', disconnect, { once: true })
    return () => {
      signal.removeEventListener('abort', disconnect)
      dispose()
    }
  }, [signal])

  async function run(action: DesktopAction) {
    if (signal.aborted || (action !== 'mode_a_stop' && active.current)) return
    const attempt: Attempt = { controller: new AbortController() }
    const previous = active.current
    active.current = attempt
    release(previous)
    setDisplay(null)
    setNotice(null)
    const live = () => active.current === attempt && !signal.aborted
    const fail = (message: GisKey) => {
      if (!live()) return
      active.current = null
      release(attempt)
      setDisplay(null)
      setConnection('modeADisconnected')
      setNotice(message)
    }
    const command = (step: DesktopAction) => request(step, desktop, attempt.controller.signal)
    const fallback = action === 'mode_a_stop' ? 'modeAStopUnknown'
      : action === 'mode_a_start' ? 'modeAStartFailed' : 'modeAConnectionFailed'
    try {
      if (action === 'mode_a_stop') {
        setConnection('modeAStopping')
        const reply = await command(action)
        if (!live()) return
        if (!reply.ok) {
          fail(reply.code ? notices[reply.code] : fallback)
          return
        }
        active.current = null
        setConnection('modeAStopped')
        setNotice('modeARevoked')
        return
      }
      if (action === 'mode_a_start') {
        setConnection('modeAStarting')
        const reply = await command(action)
        if (!live()) return
        if (!reply.ok) {
          fail(reply.code ? notices[reply.code] : fallback)
          return
        }
      }
      setConnection('modeAConnecting')
      const reply = await command('mode_a_ticket')
      if (!live()) return
      if (!reply.ok) {
        fail(reply.code ? notices[reply.code] : 'modeAConnectionFailed')
        return
      }
      const ticket = reply.ticket
      if (!ticket) {
        fail('modeAConnectionFailed')
        return
      }
      const remaining = ticket.expiresAt - Date.now()
      if (!Number.isFinite(remaining) || remaining <= 0) {
        fail('modeATicketExpired')
        return
      }
      const socket = attempt.socket = viewerSocket(ticket)
      let admitted = false
      let receivedFrame = false
      attempt.timer = setTimeout(() => { fail('modeATicketExpired') }, remaining)
      socket.onopen = () => {
        if (socket.protocol !== 'binary') {
          fail('modeAConnectionFailed')
          return
        }
        admitted = true
        clearTimeout(attempt.timer)
      }
      socket.onclose = () => {
        if (!admitted && Date.now() >= ticket.expiresAt) {
          fail('modeATicketExpired')
          return
        }
        fail(receivedFrame ? 'modeAConnectionLost' : 'modeAConnectionFailed')
      }
      socket.onmessage = ({ data }: MessageEvent<unknown>) => {
        if (!live() || socket.protocol !== 'binary') return
        const parsed = parseQgisModeAFrame(data, lastSeq.current)
        if (!parsed) return
        const url = URL.createObjectURL(new Blob([parsed.png], { type: 'image/png' }))
        if (attempt.url) URL.revokeObjectURL(attempt.url)
        attempt.url = url
        lastSeq.current = parsed.frame.seq
        receivedFrame = true
        clearTimeout(attempt.timer)
        setDisplay({ frame: parsed.frame, url })
      }
    } catch (_error) {
      fail(fallback)
    }
  }

  const receiving = connection === 'modeALive' || connection === 'modeAConnecting'
  const pending = connection === 'modeAStarting' || connection === 'modeAStopping'
  const disabled = signal.aborted || pending || connection === 'modeAStopped'
  return (
    <section className={css.card} aria-label={t('modeATitle')}>
      <div className={css.headerBlock}>
        <span>{t('modeATitle')}</span>
        <div className={css.badgeRow}>
          <span className={css.badge}>{t('modeABeta')}</span>
          <span className={css.badge}>{t('modeAReadOnly')}</span>
        </div>
      </div>
      <div className={css.headerBlock}>
        <button type="button" className={css.btn} disabled={disabled || receiving}
          onClick={() => { void run('mode_a_start') }}>{t('modeAStart')}</button>
        <button type="button" className={css.btn} disabled={signal.aborted || connection === 'modeAStopping' || connection === 'modeAStopped'}
          onClick={() => { void run('mode_a_stop') }}>{t('modeAStop')}</button>
        <button type="button" className={css.btn} disabled={disabled || receiving}
          onClick={() => { void run('mode_a_ticket') }}>{t('modeAReconnect')}</button>
        <span role="status" className={css.qgisStatus}>{t(connection)}</span>
      </div>
      {notice && <p role="alert" className={css.alert}>{t(notice)}</p>}
      {display && (
        <>
          <div className={`${css.badgeRow} ${css.muted}`}>
            <span>{t('modeAResolution')} {display.frame.width} × {display.frame.height}</span>
            <span>{t('modeAFrameSeq')} {display.frame.seq}</span>
            <code>{display.frame.frameDigest}</code>
          </div>
          <div className={css.rasterStage}>
            <img key={display.url} src={display.url} alt={t('modeAFrameAlt')} className={css.rasterImg} draggable={false}
              onLoad={() => {
                if (active.current?.url !== display.url) return
                setConnection('modeALive')
                onFrame?.(display.frame)
              }}
              onError={() => {
                const attempt = active.current
                if (attempt?.url !== display.url) return
                active.current = null
                release(attempt)
                setDisplay(null)
                setConnection('modeADisconnected')
                setNotice('modeAInvalidFrame')
              }} />
          </div>
        </>
      )}
    </section>
  )
}
