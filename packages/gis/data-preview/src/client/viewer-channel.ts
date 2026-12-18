/** Opaque viewer communication. Only the trusted srcdoc contains the per-document proof. */
export interface ViewerGrant {
  sessionId: string
  artifactRef: string
  sha256: string
  objectId: string
  proof: string
}

/** Per-navigation challenge bound to one authorized viewer document. */
export interface ViewerLoad extends ViewerGrant {
  loadGeneration: number
  challenge: string
}

function randomToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(24)), byte => byte.toString(16).padStart(2, '0')).join('')
}

/** A reload reuses the WindowProxy but must never reuse its previous challenge.
 * @param grant - Document identity and proof.
 * @param loadGeneration - Navigation counter for the iframe.
 * @returns The grant with a fresh challenge for this load.
 */
export function nextLoad(grant: ViewerGrant, loadGeneration: number): ViewerLoad {
  return { ...grant, loadGeneration, challenge: randomToken() }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Accept only a finite pick from the authorized document, generation, Session and object.
 * @param event - Untrusted viewer message.
 * @param frame - Currently mounted iframe window.
 * @param current - Active load and its expected proof.
 * @returns Three local coordinates or null on rejection.
 */
export function verifiedPick(event: MessageEvent<unknown>, frame: Window | null, current: ViewerLoad | null): number[] | null {
  if (!frame || !current || event.source !== frame || event.origin !== 'null') return null
  const data = event.data
  if (!isRecord(data) || data.type !== 'gis-pick' || data.loadGeneration !== current.loadGeneration
    || data.challenge !== current.challenge || data.proof !== current.proof
    || data.sessionId !== current.sessionId || data.artifactRef !== current.artifactRef
    || data.sha256 !== current.sha256 || data.objectId !== current.objectId
    || !Array.isArray(data.pickXyz) || data.pickXyz.length !== 3) return null
  const xyz: unknown[] = Array.from(data.pickXyz)
  return xyz.every((value): value is number => typeof value === 'number' && Number.isFinite(value)) ? xyz : null
}

/** Add one nonce-authorized observer to the delivered viewer, preserving the original script hashes and offline CSP.
 * @param html - Authenticated viewer document.
 * @param sessionId - Owning Session.
 * @param artifactRef - Authorized viewer path.
 * @param sha256 - Digest of the original document.
 * @returns The instrumented document and its grant, or null for unsupported input.
 */
export function prepareViewer(
  html: string, sessionId: string, artifactRef: string, sha256: string,
): { grant: ViewerGrant; html: string } | null {
  const raw = /<script id="viewer-data" type="application\/json">([^<]+)<\/script>/u.exec(html)?.[1]
  if (!raw || !html.includes("script-src 'sha256-") || !html.includes('</body>')) return null
  let data: unknown
  try { data = JSON.parse(raw) } catch { return null }
  if (!isRecord(data) || data.sessionId !== sessionId || typeof data.objectId !== 'string' || !data.objectId) return null
  const grant = { sessionId, artifactRef, sha256, objectId: data.objectId, proof: randomToken() }
  const nonce = randomToken()
  // The offline viewer exposes the selected surface in local metres, to millimetre precision.
  const script = `<script nonce="${nonce}">(() => {
    let load
    addEventListener('message', event => {
      if (event.source === parent && event.data?.type === 'gis-boot') load = event.data
    })
    const el = id => document.getElementById(id)
    const model = JSON.parse(el('viewer-data').textContent)
    new MutationObserver(() => {
      if (!load || el('coordinates').hidden || el('export').disabled) return
      const pickXyz = ['x','y','z'].map(axis => parseFloat(el('coordinate-' + axis).textContent))
      parent.postMessage({...load, type: 'gis-pick', proof: '${grant.proof}', sessionId: model.sessionId,
        objectId: model.objectId, pickXyz}, '*')
    }).observe(el('coordinates'), {childList:true, subtree:true, characterData:true})
  })()</script>`
  return { grant, html: html.replace("script-src 'sha256-", "script-src 'nonce-" + nonce + "' 'sha256-")
    .replace('</body>', () => script + '</body>') }
}
