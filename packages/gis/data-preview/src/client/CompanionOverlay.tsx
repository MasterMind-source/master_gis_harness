/** Owner controls and redacted audit for the Session's isolated desktop. */
import { useEffect, useId, useRef, useState, type CSSProperties } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  ComputerUseAcquire, ComputerUseAudit, ComputerUseController, ComputerUseDecision, ComputerUseDesktop,
  ComputerUseGuard, ComputerUsePending, ComputerUseResult, ComputerUseStatus,
} from '../types.ts'
import type { GisKey } from './locales.ts'
import css from './GisPreview.module.css'

/** Request bodies for the companion's Host operations. */
export interface CompanionRequests {
  getLeaseStatus: ComputerUseController
  getAuditLog: ComputerUseController
  acquireLease: ComputerUseAcquire
  releaseLease: ComputerUseGuard
  approveAction: ComputerUseDecision
  rejectAction: ComputerUseDecision
  emergencyStop: ComputerUseDesktop
}

type Method = keyof CompanionRequests
type Mutation = Exclude<Method, 'getLeaseStatus' | 'getAuditLog'>

/** Call an authenticated Session RPC. Undefined indicates a transport failure. */
export type RequestCompanion = <M extends Method>(sessionId: SessionId, method: M, body: CompanionRequests[M],
  signal: AbortSignal) => Promise<ComputerUseResult | undefined>

type Props = { sessionId: SessionId; request: RequestCompanion; t: Translate<GisKey> }

let controller: ComputerUseController | undefined

/** @returns The page-private UUID v4 shared by the companion and Mode A status reads. */
export function companionController(): ComputerUseController {
  if (!controller) {
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    const view = new DataView(bytes.buffer)
    view.setUint8(6, (view.getUint8(6) & 0x0f) | 0x40)
    view.setUint8(8, (view.getUint8(8) & 0x3f) | 0x80)
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
    controller = { controllerInstanceId: [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-') }
  }
  return controller
}

const pollIntervalMs = 1000
const dock: CSSProperties = {
  position: 'fixed', insetInlineStart: 'auto', insetBlockStart: 'auto', insetInlineEnd: '1rem', insetBlockEnd: '1rem',
  margin: 0, padding: 0, border: 0, background: 'transparent', overflow: 'visible', zIndex: 40,
  width: 'min(29rem, calc(100% - 2rem))', display: 'flex', flexDirection: 'column-reverse',
  alignItems: 'flex-end', gap: '0.5rem', pointerEvents: 'none',
  color: 'var(--dsw-alias-label-primary)', fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
}
const surface: CSSProperties = {
  pointerEvents: 'auto', boxSizing: 'border-box', maxWidth: '100%', boxShadow: 'var(--dsw-elevation-prominent)',
}
const pill: CSSProperties = { ...surface, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', borderRadius: '1.25rem' }
const drawer: CSSProperties = { ...surface, width: '100%', maxHeight: '70dvh', overflow: 'auto', padding: '0.875rem', gap: '0.75rem' }
const stopStyle: CSSProperties = { color: 'var(--dsw-alias-state-error-primary)', borderColor: 'currentColor' }
const badgeStyle: CSSProperties = { fontWeight: 500 }

const actionLabels: Record<NonNullable<ComputerUseAudit['actionCategory']>, GisKey> = {
  click: 'companionClick', type: 'companionType', hotkey: 'companionHotkey',
}
const auditLabels: Record<ComputerUseAudit['event'], GisKey> = {
  acquired: 'companionAuditAcquired', released: 'companionAuditReleased', revoked: 'companionAuditRevoked',
  proposed: 'companionAuditProposed', rejected: 'companionAuditRejected', expired: 'companionAuditExpired',
  stale: 'companionAuditStale', executing: 'companionExecuting', executed: 'companionAuditExecuted',
  unavailable: 'companionAuditUnavailable', unknown: 'companionAuditUnknown', stopped: 'companionStopped',
}
const failureLabels: Record<Extract<ComputerUseResult, { ok: false }>['code'], GisKey> = {
  DENIED: 'companionDenied', INVALID_INPUT: 'companionRequestFailed', BUSY: 'companionBusy',
  STALE_LEASE: 'companionLeaseChanged', STALE_FRAME: 'companionActionChanged', INVALID_APPROVAL: 'companionActionChanged',
  EMERGENCY_STOPPED: 'companionStopped', EXECUTOR_UNAVAILABLE: 'companionAuditUnavailable',
  OUTCOME_UNKNOWN: 'companionOutcomeUnknown', UNAVAILABLE: 'companionRequestFailed',
}

type CompanionState = ComputerUseStatus | { error: GisKey; stopTarget: ComputerUseDesktop | null } | null

function observe(previous: CompanionState, result: ComputerUseResult | undefined): CompanionState {
  if (result?.ok) {
    const status = result.status
    return status.desktop || status.held || status.pending || status.executing || status.emergencyStopped ? status : null
  }
  if (!previous && result?.code !== 'EMERGENCY_STOPPED') return null
  // Lock loss makes lease reads unavailable. Only Emergency Stop can use the last confirmed desktop generation.
  const target = previous && ('error' in previous ? previous.stopTarget : !previous.emergencyStopped && previous.desktop)
  return {
    error: result ? failureLabels[result.code] : 'companionRequestFailed',
    stopTarget: target && (!result || result.code === 'UNAVAILABLE') ? target : null,
  }
}

function ActionDiff({ pending, t, formatTime }: { pending: ComputerUsePending; t: Props['t']; formatTime: Intl.DateTimeFormat }) {
  const { preview } = pending
  const target = preview.actionCategory === 'click' ? t('companionCoordinates', { x: preview.x, y: preview.y })
    : preview.actionCategory === 'type' ? t('companionRedactedText', { length: preview.length }) : preview.key
  return <dl style={{ margin: 0, overflowWrap: 'anywhere' }}>
    <dt>{t('companionActionCategory')}</dt><dd>{t(actionLabels[preview.actionCategory])}</dd>
    <dt>{t('companionTarget')}</dt><dd>{target}</dd>
    <dt>{t('companionFrameFingerprint')}</dt><dd><code>{pending.frameDigest}</code></dd>
    <dt>{t('companionTargetFingerprint')}</dt><dd><code>{pending.targetSpecDigest}</code></dd>
    <dt>{t('companionExpires')}</dt>
    <dd><time dateTime={new Date(pending.expiresAt).toISOString()}>{formatTime.format(pending.expiresAt)}</time></dd>
  </dl>
}

function AuditTimeline({ entries, t, formatTime }: {
  entries: ComputerUseAudit[] | undefined
  t: Props['t']
  formatTime: Intl.DateTimeFormat
}) {
  if (!entries?.length) return <p>{t(entries ? 'companionAuditEmpty' : 'companionAuditLoading')}</p>
  return <ol aria-label={t('companionAudit')} style={{ margin: 0, paddingInlineStart: '1.25rem' }}>
    {entries.slice().reverse().map((entry, index) => <li key={`${entry.timestamp}:${entries.length - index}`}>
      <time dateTime={new Date(entry.timestamp).toISOString()}>{formatTime.format(entry.timestamp)}</time>
      {' · '}{t(auditLabels[entry.event])}
      {entry.actionCategory && <> · {t(actionLabels[entry.actionCategory])}</>}
      {entry.leaseGeneration !== null && <> · {t('companionLeaseNumber', { generation: entry.leaseGeneration })}</>}
    </li>)}
  </ol>
}

/** @param props - The active Session, authenticated RPC adapter and localized labels.
 * @returns Desktop controls and failures for this Session, hidden until a desktop or controller is observed.
 */
export function CompanionOverlay(props: Props) {
  return <SessionCompanion key={props.sessionId} {...props} />
}

function SessionCompanion({ sessionId, request, t }: Props) {
  const drawerId = useId()
  const content = useRef<HTMLDivElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const close = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [state, setState] = useState<CompanionState>(null)
  const [entries, setEntries] = useState<ComputerUseAudit[]>()
  const [commandError, setCommandError] = useState<GisKey>()
  const [running, setRunning] = useState<Mutation>()
  const [refresh, setRefresh] = useState(0)
  const [expired, setExpired] = useState<string>()
  const [decided, setDecided] = useState<string>()
  const lifetime = useRef<AbortController>()
  const operation = useRef<{ method: Mutation }>()
  const revision = useRef(0)
  const visible = !!state || !!running || !!commandError
  const status = state && !('error' in state) ? state : null
  const failure = state && 'error' in state ? state : null
  const readError = failure?.error

  useEffect(() => {
    const abort = new AbortController()
    lifetime.current = abort
    return () => { abort.abort() }
  }, [])

  useEffect(() => {
    const element = content.current
    if (element?.showPopover) {
      element.setAttribute('popover', 'manual')
      element.showPopover()
    }
    return () => {
      element?.removeAttribute('popover')
    }
  }, [visible])

  useEffect(() => {
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const method = open ? 'getAuditLog' : 'getLeaseStatus'
    async function read() {
      const before = revision.current
      const result = await request(sessionId, method, companionController(), abort.signal).catch(() => undefined)
      if (abort.signal.aborted) return
      if (before === revision.current) {
        setState(previous => observe(previous, result))
        if (result?.ok && result.entries) setEntries(result.entries)
        if (result?.ok === false && (result.code === 'DENIED' || result.code === 'STALE_LEASE')) setEntries(undefined)
      }
      timer = setTimeout(() => { void read() }, pollIntervalMs)
    }
    void read()
    return () => {
      abort.abort()
      clearTimeout(timer)
    }
  }, [open, refresh, request, sessionId])

  useEffect(() => {
    if (!open) return
    if (!visible) {
      setOpen(false)
      setEntries(undefined)
      return
    }
    close.current?.focus()
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !content.current?.contains(event.target)) setOpen(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      setOpen(false)
      toggle.current?.focus()
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('keydown', escape)
    }
  }, [open, visible])

  const desktop = status?.desktop
  const generation = status?.held && status.leaseGeneration !== null && status.leaseGeneration > status.revokedGeneration
    ? status.leaseGeneration : null
  const available = desktop && !status.emergencyStopped && !status.executing
  const proposal = available && generation !== null ? status.pending : null
  const nonce = proposal?.nonce
  const expiresAt = proposal?.expiresAt
  useEffect(() => {
    if (nonce === undefined || expiresAt === undefined) return
    const timer = setTimeout(() => { setExpired(nonce) }, Math.max(0, expiresAt - Date.now()))
    return () => { clearTimeout(timer) }
  }, [nonce, expiresAt])

  if (!visible) return null
  const pending = proposal && nonce !== decided && nonce !== expired && proposal.expiresAt > Date.now() ? proposal : null
  const label = !status ? readError ? 'companionUnavailable' : 'companionChecking'
    : status.emergencyStopped ? 'companionStopped' : status.executing ? 'companionExecuting'
      : status.held ? 'companionActive' : 'companionIdle'
  const error = commandError ?? readError

  async function run<M extends Mutation>(method: M, body: CompanionRequests[M]) {
    const signal = lifetime.current?.signal
    const previous = operation.current
    if (!signal) return
    const cancelled = () => signal.aborted
    if (cancelled() || (previous && (method !== 'emergencyStop' || previous.method === 'emergencyStop'))) return
    const attempt = { method }
    operation.current = attempt
    revision.current += 1
    setRunning(method)
    setCommandError(undefined)
    if (method === 'approveAction' || method === 'rejectAction') setDecided(nonce)
    const result = await request(sessionId, method, body, signal).catch(() => undefined)
    if (operation.current !== attempt || cancelled()) return
    operation.current = undefined
    revision.current += 1
    setRunning(undefined)
    setState(previous => observe(previous, result))
    if (result && !result.ok && (result.code === 'DENIED' || result.code === 'STALE_LEASE')) setEntries(undefined)
    const unknownOutcome = !result || (!result.ok && result.code === 'OUTCOME_UNKNOWN')
    if (method === 'emergencyStop' && (unknownOutcome || (result.ok && !result.status.emergencyStopped))) {
      setCommandError('companionStopUnknown')
    } else if (method === 'approveAction' && unknownOutcome) {
      setCommandError('companionOutcomeUnknown')
    } else if (!result?.ok) {
      setCommandError(result ? failureLabels[result.code] : 'companionRequestFailed')
    }
    setRefresh(value => value + 1)
  }

  const guard = generation !== null ? { ...companionController(), leaseGeneration: generation } : undefined
  const acquire = available && !status.held && !running ? desktop : undefined
  const release = available && !running ? guard : undefined
  const stopDesktop = running === 'emergencyStop' || status?.emergencyStopped ? undefined : desktop ?? failure?.stopTarget
  const stop = () => { if (stopDesktop) void run('emergencyStop', stopDesktop) }
  const decide = (method: 'approveAction' | 'rejectAction') => {
    if (guard && pending && pending.expiresAt > Date.now()) void run(method, { ...guard, nonce: pending.nonce })
  }
  const formatTime = new Intl.DateTimeFormat(t('qgisDateLocale'), { dateStyle: 'short', timeStyle: 'medium' })

  return <div ref={content} style={dock}>
    <div className={css.card} style={pill}>
      <button ref={toggle} type="button" className={css.btn} style={{ borderRadius: '1rem' }}
        aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? drawerId : undefined}
        onClick={() => { setOpen(value => !value) }}>
        <span>{t('companionTitle')}</span>
        <span className={css.badge} style={badgeStyle}>{t('companionBeta')}</span>
        <span className={css.badge} style={badgeStyle} role="status">{t(label)}</span>
        {pending && <span className={css.badge} style={badgeStyle}>{t('companionOnePending')}</span>}
      </button>
      <button type="button" className={css.btn} style={stopStyle} disabled={!stopDesktop} onClick={stop}>
        {t('companionStop')}
      </button>
    </div>
    {error && <p className={css.card} style={{ ...surface, margin: 0 }} role="alert">{t(error)}</p>}
    {open && <section id={drawerId} role="dialog" aria-labelledby={`${drawerId}-title`} className={css.card} style={drawer}>
      <header className={css.headerTitleRow}>
        <h2 id={`${drawerId}-title`} style={{ margin: 0, fontSize: '1em', fontWeight: 500 }}>{t('companionDrawer')}</h2>
        <span className={css.badge} style={badgeStyle}>{t('companionBeta')}</span>
        <button ref={close} type="button" className={css.btn} onClick={() => {
          setOpen(false)
          toggle.current?.focus()
        }}>{t('close')}</button>
      </header>
      <p style={{ margin: 0 }}>{t('companionScope')}</p>
      <div className={css.card} style={{ overflowWrap: 'anywhere' }}>
        {desktop ? <>
          <span>{t('companionDesktop')}{' · '}<code>{desktop.projectId}</code></span>
          <span>{t('companionDesktopNumber', { generation: desktop.desktopGeneration })}</span>
        </> : <span>{t('companionNoDesktop')}</span>}
        {guard && <span>{t('companionLeaseNumber', { generation: guard.leaseGeneration })}</span>}
        {status?.held && !guard && <span>{t('companionOtherHolder')}</span>}
        <div className={css.badgeRow}>
          <button type="button" className={css.btn} disabled={!acquire} onClick={() => {
            if (acquire) void run('acquireLease', { ...acquire, ...companionController() })
          }}>{t('companionAcquire')}</button>
          <button type="button" className={css.btn} disabled={!release} onClick={() => {
            if (release) void run('releaseLease', release)
          }}>{t('companionRelease')}</button>
          <button type="button" className={css.btn} style={stopStyle} disabled={!stopDesktop} onClick={stop}>
            {t('companionStop')}
          </button>
        </div>
      </div>
      <section className={css.card} aria-label={t('companionApproval')}>
        {pending ? <>
          <ActionDiff pending={pending} t={t} formatTime={formatTime} />
          <div className={css.badgeRow}>
            <button type="button" className={css.btn} disabled={!!running} onClick={() => { decide('approveAction') }}>
              {t('companionApprove')}
            </button>
            <button type="button" className={css.btn} disabled={!!running} onClick={() => { decide('rejectAction') }}>
              {t('companionReject')}
            </button>
          </div>
        </> : <p style={{ margin: 0 }}>{t(proposal && expired === nonce ? 'companionAuditExpired' : 'companionNoPending')}</p>}
      </section>
      <section className={css.card} aria-label={t('companionAudit')}>
        <h3 style={{ margin: 0, fontSize: '1em', fontWeight: 500 }}>{t('companionAudit')}</h3>
        {(entries || !readError) && <AuditTimeline entries={entries} t={t} formatTime={formatTime} />}
      </section>
    </section>}
  </div>
}
