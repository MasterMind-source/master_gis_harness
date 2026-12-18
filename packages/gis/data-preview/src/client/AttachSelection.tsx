/** Attach only after an explicit user action and a successful host grant. */
import { useEffect, useRef, useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SelectionIntent } from '../types.ts'
import type { GisKey } from './locales.ts'
import css from './GisPreview.module.css'

export type AttachSelection = (sessionId: SessionId, intent: SelectionIntent, label: string, signal: AbortSignal) => Promise<boolean>

export function SelectionButton({ sessionId, intent, attach, label, signal, t }: {
  sessionId: SessionId
  intent: SelectionIntent
  attach: AttachSelection
  label: string
  signal: AbortSignal
  t: (key: GisKey) => string
}) {
  const [state, setState] = useState<'idle' | 'busy' | 'attached' | 'failed'>('idle')
  const operation = useRef<AbortController | null>(null)
  useEffect(() => () => operation.current?.abort(), [])
  const send = async () => {
    setState('busy')
    operation.current?.abort()
    operation.current = new AbortController()
    const owned = AbortSignal.any([signal, operation.current.signal])
    const ok = await attach(sessionId, intent, label, owned).catch(() => false)
    if (!owned.aborted) setState(ok ? 'attached' : 'failed')
  }
  return <div className={css.controlRow}>
    <button type="button" data-testid="gis-attach-selection" className={css.btn}
      disabled={state === 'busy'} onClick={() => void send()}>{t('attachSelection')}</button>
    {state === 'failed' && <span role="alert">{t('attachFailed')}</span>}
    {state === 'attached' && <span role="status">{t('attached')}</span>}
  </div>
}
