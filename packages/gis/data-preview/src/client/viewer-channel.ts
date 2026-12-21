/** Opaque viewer communication. Only the trusted srcdoc contains the per-document proof. */
import type { QgisFrame, QgisPixel } from '../types.ts'
import type { QgisSpatialTarget } from '../qgis-interaction.ts'
import { qgisClickBack } from '../click-back.ts'

/** Session and artifact identity bound to one trusted viewer document. */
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

function message(event: MessageEvent<unknown>, frame: Window | null, current: ViewerLoad | null, type: string) {
  if (!frame || !current || event.source !== frame || event.origin !== 'null') return null
  const data = event.data
  if (!isRecord(data) || data.type !== type || data.loadGeneration !== current.loadGeneration
    || data.challenge !== current.challenge || data.proof !== current.proof
    || data.sessionId !== current.sessionId || data.artifactRef !== current.artifactRef
    || data.sha256 !== current.sha256 || data.objectId !== current.objectId) return null
  return data
}

/** Match a Studio selection to the active viewer and frame.
 * @param event - Viewer click-back message carrying a Studio selection.
 * @param frame - Mounted iframe window.
 * @param current - Authorized document and load challenge.
 * @param displayed - Revision and sequence of the currently visible PNG.
 * @returns A mintable intent only for the displayed frame.
 */
export function verifiedQgisPick(event: MessageEvent<unknown>, frame: Window | null, current: ViewerLoad | null,
  displayed: Pick<QgisFrame, 'projectRevision' | 'requestSeq'> & Partial<Pick<QgisFrame, 'layers' | 'selection'>>,
): ReturnType<typeof qgisClickBack> {
  const data = message(event, frame, current, 'gis-qgis-pick')
  if (!data || data.requestSeq !== displayed.requestSeq) return null
  const intent = qgisClickBack(data.selection)
  if (!intent || intent.revision !== displayed.projectRevision) return null
  if (displayed.selection !== undefined && (!displayed.selection || displayed.selection.layerId !== intent.layerId
    || displayed.selection.dataDigest !== intent.dataDigest || displayed.selection.fid !== intent.fid)) return null
  if (displayed.layers && !displayed.layers.some(layer =>
    layer.layerId === intent.layerId && layer.dataDigest === intent.dataDigest)) return null
  return intent
}

/** Accept only a finite pick from the authorized document, generation, Session and object.
 * @param event - Untrusted viewer message.
 * @param frame - Currently mounted iframe window.
 * @param current - Active load and its expected proof.
 * @returns Three local coordinates or null on rejection.
 */
export function verifiedPick(event: MessageEvent<unknown>, frame: Window | null, current: ViewerLoad | null): number[] | null {
  const data = message(event, frame, current, 'gis-pick')
  if (!data || !Array.isArray(data.pickXyz) || data.pickXyz.length !== 3) return null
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
): { grant: ViewerGrant; html: string; frameId?: string } | null {
  const raw = /<script id="viewer-data" type="application\/json">([^<]+)<\/script>/u.exec(html)?.[1]
  if (!raw || !html.includes("script-src 'sha256-") || !html.includes('</body>')) return null
  let data: unknown
  try { data = JSON.parse(raw) } catch { return null }
  if (!isRecord(data) || data.sessionId !== sessionId || typeof data.objectId !== 'string' || !data.objectId) return null
  const grant = { sessionId, artifactRef, sha256, objectId: data.objectId, proof: randomToken() }
  const frameId = isRecord(data.frame) && typeof data.frame.id === 'string' ? data.frame.id : undefined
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
  return { grant, ...(frameId ? { frameId } : {}),
    html: html.replace("script-src 'sha256-", "script-src 'nonce-" + nonce + "' 'sha256-")
      .replace('</body>', () => script + '</body>') }
}

/** Resolve only clicks from the document that displayed this frame.
 * @param event - Untrusted pixel request.
 * @param frame - Mounted document window.
 * @param current - Per-load authorization.
 * @param displayed - Frame obtained from Studio.
 * @returns A pixel bound to the Host frame or null.
 */
export function verifiedQgisPixel(event: MessageEvent<unknown>, frame: Window | null, current: ViewerLoad,
  displayed: QgisFrame): QgisPixel | null {
  const data = message(event, frame, current, 'gis-qgis-pixel')
  if (!data || data.requestSeq !== displayed.requestSeq || typeof data.x !== 'number' || typeof data.y !== 'number'
    || !Number.isSafeInteger(data.x) || !Number.isSafeInteger(data.y) || data.x < 0 || data.y < 0) return null
  return { projectRevision: displayed.projectRevision, requestSeq: displayed.requestSeq, x: data.x, y: data.y }
}

/** Read a point or rectangle from the authorized viewer in project coordinates.
 * @param event - Viewer gesture with image pixel coordinates.
 * @param frame - Mounted viewer window.
 * @param current - Per-load authorization.
 * @param displayed - Render with its actual extent and pixel dimensions.
 * @returns A Studio spatial selector for this frame, or null for an invalid gesture.
 */
export function verifiedQgisSpatialTarget(event: MessageEvent<unknown>, frame: Window | null, current: ViewerLoad,
  displayed: QgisFrame): QgisSpatialTarget | null {
  if (!displayed.interaction) return null
  const { width, height, extent: [west, south, east, north] } = displayed.interaction
  const dx = (east - west) / width
  const dy = (north - south) / height
  const pixel = verifiedQgisPixel(event, frame, current, displayed)
  if (pixel && pixel.x < width && pixel.y < height) {
    return { point: { x: west + pixel.x * dx, y: north - pixel.y * dy, tolerance: 4 * Math.max(dx, dy) } }
  }
  const box = message(event, frame, current, 'gis-qgis-box')
  if (!box || box.requestSeq !== displayed.requestSeq) return null
  const { x, y, right, bottom } = box
  if (typeof x !== 'number' || typeof y !== 'number' || typeof right !== 'number' || typeof bottom !== 'number'
    || ![x, y, right, bottom].every(Number.isSafeInteger) || x < 0 || y < 0
    || x >= right || y >= bottom || right > width || bottom > height) return null
  return { bbox: [west + x * dx, north - bottom * dy, west + right * dx, north - y * dy] }
}

/** Build an offline viewer for a single Studio frame. The proof stays in the opaque document.
 * @param sessionId - Authorized Session.
 * @param artifactRef - Relative project path.
 * @param frame - Host-rendered PNG and optional feature hit.
 * @returns Document and matching challenge grant.
 */
export function prepareQgisViewer(sessionId: string, artifactRef: string, frame: QgisFrame): { grant: ViewerGrant; html: string } {
  const grant = { sessionId, artifactRef, sha256: frame.sha256,
    objectId: JSON.stringify([frame.projectRevision, frame.requestSeq]), proof: randomToken() }
  const nonce = randomToken()
  const payload = JSON.stringify({ ...grant, requestSeq: frame.requestSeq, selection: frame.selection }).replaceAll('<', '\\u003c')
  const html = `<!doctype html><meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; img-src data:; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'">
    <style nonce="${nonce}">
      body{margin:0;display:grid;height:100vh;place-items:center;overflow:hidden}
      img{display:block;max-width:100%;max-height:100vh;cursor:crosshair;touch-action:none}
      #box{position:fixed;pointer-events:none;border:1px dashed white;outline:1px solid black}
    </style>
    <img draggable="false" alt="" src="data:image/png;base64,${frame.png}"><div id="box" hidden></div>
    <script nonce="${nonce}">
      const hit = ${payload}
      const image = document.querySelector('img')
      const box = document.getElementById('box')
      let drag
      const locate = (e, rect) => ({
        x: Math.max(0, Math.min(rect.width, e.clientX - rect.left)),
        y: Math.max(0, Math.min(rect.height, e.clientY - rect.top)),
      })
      const bounds = (start, end) => ({
        x: Math.min(start.x, end.x), y: Math.min(start.y, end.y),
        right: Math.max(start.x, end.x), bottom: Math.max(start.y, end.y),
      })
      const reset = () => { drag = undefined; box.hidden = true }
      addEventListener('message', event => {
        if (event.source !== parent || event.data?.type !== 'gis-boot') return
        const {challenge, loadGeneration} = event.data
        const send = data => parent.postMessage({...hit, challenge, loadGeneration, ...data}, '*')
        if (hit.selection) send({type:'gis-qgis-pick'})
        if (!${Boolean(frame.interaction)}) {
          image.onclick = e => {
            const rect = image.getBoundingClientRect()
            send({type:'gis-qgis-pixel', x:Math.floor((e.clientX-rect.left)*image.naturalWidth/rect.width),
              y:Math.floor((e.clientY-rect.top)*image.naturalHeight/rect.height)})
          }
          return
        }
        reset()
        image.onpointerdown = e => {
          if (!e.isPrimary || e.button !== 0) return
          const rect = image.getBoundingClientRect()
          drag = { id: e.pointerId, rect, start: locate(e, rect) }
          image.setPointerCapture(e.pointerId)
        }
        image.onpointermove = e => {
          if (!drag || drag.id !== e.pointerId) return
          const { rect, start } = drag
          const { x, y, right, bottom } = bounds(start, locate(e, rect))
          box.hidden = right - x < 3 && bottom - y < 3
          Object.assign(box.style, { left: rect.left + x + 'px', top: rect.top + y + 'px',
            width: right - x + 'px', height: bottom - y + 'px' })
        }
        image.onlostpointercapture = reset
        image.onpointerup = e => {
          if (!drag || drag.id !== e.pointerId) return
          const { rect, start } = drag
          const { x, y, right, bottom } = bounds(start, locate(e, rect))
          reset()
          if (!rect.width || !rect.height || !image.naturalWidth || !image.naturalHeight) return
          const sx = image.naturalWidth / rect.width, sy = image.naturalHeight / rect.height
          const left = Math.min(image.naturalWidth - 1, Math.floor(x * sx))
          const top = Math.min(image.naturalHeight - 1, Math.floor(y * sy))
          if (right - x < 3 && bottom - y < 3) {
            send({type:'gis-qgis-pixel', x:left, y:top})
          } else {
            send({type:'gis-qgis-box', x:left, y:top, right:Math.max(left + 1, Math.ceil(right * sx)),
              bottom:Math.max(top + 1, Math.ceil(bottom * sy))})
          }
        }
      })
    </script>`
  return { grant, html }
}
