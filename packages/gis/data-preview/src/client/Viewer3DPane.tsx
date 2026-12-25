/** Opaque-origin sandboxed 3D viewer sidebar pane with Session + SHA-256 authorization and WebGL2 fallback. */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ViewerDeliveryResult } from '../types.ts'
import { zh, type GisKey } from './locales.ts'
import { SelectionButton, type AttachSelection } from './AttachSelection.tsx'
import { nextLoad, prepareViewer, verifiedPick, type ViewerLoad } from './viewer-channel.ts'
import css from './GisPreview.module.css'

export type FetchViewer3D = (
  sessionId: SessionId,
  artifactRef: string,
  expectedSha256: string,
  signal: AbortSignal,
) => Promise<ViewerDeliveryResult>

const SHA256_RE = /^[a-f0-9]{64}$/u

function extractInitialSha(address: string): string {
  const hashMatch = /(?:[?#&]sha256=)([a-f0-9]{64})/iu.exec(address)
  return hashMatch?.[1]?.toLowerCase() ?? ''
}

function detectWebGL2(): boolean {
  if (typeof document === 'undefined') return false
  try {
    const canvas = document.createElement('canvas')
    const gl = canvas.getContext('webgl2')
    return Boolean(gl)
  } catch {
    return false
  }
}

export function Viewer3DPane({
  sessionId,
  artifactRef,
  address,
  signal,
  fetchViewer3d,
  attach,
  t,
}: {
  sessionId: SessionId
  artifactRef: string
  address: string
  signal: AbortSignal
  fetchViewer3d: FetchViewer3D
  attach: AttachSelection
  t: (key: GisKey) => string
}) {
  const initialSha = useMemo(() => extractInitialSha(address), [address])
  const [shaInput, setShaInput] = useState(initialSha)
  const [activeSha, setActiveSha] = useState(initialSha)
  const [nonce, setNonce] = useState(0)
  const [result, setResult] = useState<ViewerDeliveryResult | null>(null)
  const [loading, setLoading] = useState(false)
  const webgl2Available = useMemo(() => detectWebGL2(), [])

  const frame = useRef<HTMLIFrameElement>(null)
  const generation = useRef(0)
  const load = useRef<ViewerLoad | null>(null)
  const [pick, setPick] = useState<{ load: ViewerLoad; xyz: number[] } | null>(null)
  const viewer = useMemo(() => result?.ok && result.sha256 === activeSha
    ? prepareViewer(result.html, sessionId, artifactRef, activeSha) : null, [result, sessionId, artifactRef, activeSha])

  useEffect(() => {
    if (!viewer) return
    const receive = (event: MessageEvent) => {
      const current = load.current
      if (signal.aborted || !current || current.proof !== viewer.grant.proof) return
      const xyz = verifiedPick(event, frame.current?.contentWindow ?? null, current)
      if (xyz) setPick({ load: current, xyz })
    }
    window.addEventListener('message', receive)
    return () => { window.removeEventListener('message', receive) }
  }, [viewer, signal])

  const bootViewer = () => {
    const target = frame.current?.contentWindow
    setPick(null)
    load.current = null
    generation.current++
    if (!viewer || !target || signal.aborted) return
    const current = nextLoad(viewer.grant, generation.current)
    load.current = current
    target.postMessage({ type: 'gis-boot', challenge: current.challenge, loadGeneration: current.loadGeneration,
      artifactRef, sha256: current.sha256 }, '*')
  }

  useEffect(() => {
    setShaInput(initialSha)
    setActiveSha(initialSha)
  }, [initialSha])

  useEffect(() => {
    if (!SHA256_RE.test(activeSha)) {
      setResult(null)
      setLoading(false)
      return
    }
    const controller = new AbortController()
    const owned = AbortSignal.any([controller.signal, signal])
    setLoading(true)
    setResult(null)
    void fetchViewer3d(sessionId, artifactRef, activeSha, owned).then((reply) => {
      if (!owned.aborted) {
        setResult(reply)
        setLoading(false)
      }
    }).catch(() => {
      if (!owned.aborted) {
        setResult({ ok: false, code: 'INPUT_CHANGED' })
        setLoading(false)
      }
    })
    return () => { controller.abort() }
  }, [sessionId, artifactRef, activeSha, signal, fetchViewer3d, nonce])

  const submitSha = () => {
    const normalized = shaInput.trim().toLowerCase()
    if (SHA256_RE.test(normalized)) {
      setActiveSha(normalized)
      setNonce(v => v + 1)
    }
  }

  return (
    <div data-testid="gis-3d-pane" className={`${css.card} ${css.body}`}>
      <div className={css.headerBlock}>
        <div className={css.headerTitleRow}>
          <h3 className={css.fileName}>{t('viewer3dTitle')}</h3>
          <div className={css.badgeRow}>
            <span className={`${css.badge} ${css.badgeCrs}`}>{t('viewer3dSandboxBadge')}</span>
            {result?.ok && <span className={`${css.badge} ${css.badgeVerified}`} data-testid="gis-3d-auth-badge">{t('scienceVerified')}</span>}
          </div>
        </div>
        <div className={css.muted}>{artifactRef}</div>
        {result?.ok && (
          <details className={css.evidenceDetails}>
            <summary className={css.evidenceSummary}>{t('evidenceDrawer')}</summary>
            <dl className={css.evidenceGrid}>
              <div><dt>{t('session')}</dt><dd>{sessionId}</dd></div>
              <div><dt>{t('path')}</dt><dd>{artifactRef}</dd></div>
              <div><dt>{t('hash')}</dt><dd>{result.sha256}</dd></div>
            </dl>
          </details>
        )}
      </div>
      <div className={css.controlRow}>
        <label className={css.fieldLabel} style={{ flex: '1 1 280px' }}>
          <span>{t('viewer3dShaLabel')}</span>
          <input
            data-testid="gis-3d-sha-input"
            className={`${css.input} ${css.inputMono}`}
            style={{ flex: 1, minWidth: 180 }}
            value={shaInput}
            placeholder={t('viewer3dShaPlaceholder')}
            onChange={(e) => { setShaInput(e.target.value) }}
            onKeyDown={(e) => { if (e.key === 'Enter') submitSha() }}
          />
        </label>
        <button
          type="button"
          className={`${css.btn} ${css.btnPrimary}`}
          data-testid="gis-3d-load-btn"
          disabled={!SHA256_RE.test(shaInput.trim().toLowerCase())}
          onClick={submitSha}
        >
          {t('viewer3dLoad')}
        </button>
      </div>

      {!SHA256_RE.test(activeSha) && (
        <div className={css.notice} data-testid="gis-3d-need-sha">{t('viewer3dNeedSha')}</div>
      )}

      {loading && <p role="status" className={css.muted}>{t('loading')}</p>}

      {result && !result.ok && (
        <div className={css.alert} role="alert" data-testid="gis-3d-refusal">
          <span>{t(Object.hasOwn(zh, result.code) ? result.code : 'READ_FAILED')} ({result.code})</span>
          <button type="button" className={css.btn} onClick={() => { setNonce(v => v + 1) }}>{t('retry')}</button>
        </div>
      )}

      {result?.ok && (
        !webgl2Available ? (
          <div className={css.fallbackBox} role="status" data-testid="gis-3d-webgl2-fallback">
            <strong>{t('webgl2UnavailableTitle')}</strong>
            <p style={{ margin: 0 }}>{t('webgl2UnavailableBody')}</p>
            <dl className={css.evidenceGrid}>
              <div><dt>{t('path')}</dt><dd>{artifactRef}</dd></div>
              <div><dt>{t('hash')}</dt><dd>{result.sha256}</dd></div>
            </dl>
          </div>
        ) : (
          <>
            {viewer && pick && pick.load.proof === viewer.grant.proof && (
              <SelectionButton key={JSON.stringify([pick.load.proof, pick.load.loadGeneration, pick.xyz])}
                {...{ sessionId, attach, signal, t }} details={{ crs: viewer.frameId }} onReselect={() => { setPick(null) }}
                label={pick.load.objectId + ' / ' + pick.xyz.join(', ')}
                intent={{ kind: 'pick', path: artifactRef, objectId: pick.load.objectId, sha256: pick.load.sha256, pickXyz: pick.xyz }} />
            )}
            <iframe
              ref={frame}
              onLoad={bootViewer}
              key={result.sha256}
              data-testid="gis-3d-sandbox-frame"
              className={css.sandboxFrame}
              sandbox="allow-scripts"
              srcDoc={viewer?.html ?? result.html}
              title={t('viewer3dTitle')}
            />
          </>
        )
      )}
    </div>
  )
}
