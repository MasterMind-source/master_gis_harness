/** Supervisor pipe protocol and the trusted DSH proxy preload. The launch grant can travel only to the local Messages route. */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { isMainThread } from 'node:worker_threads'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u

type FreezeRequest = {
  line: string
  readReply(line?: string): 'frozen' | 'busy' | 'released' | 'rejected' | undefined
}

/** One client per child. Write each line to child.stdin in creation order and feed
 * child.stdout lines to readReply. Ignore undefined results. Timeout or pipe loss
 * leaves the outcome unknown, including whether admission is still closed. */
export class FreezeClient {
  #sequence = 0
  #sessionToken

  /** @param sessionToken - Per-launch proxy grant, retained in memory only. */
  constructor(sessionToken = '') {
    if (typeof sessionToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(sessionToken)) {
      throw new Error('Invalid Host control credential')
    }
    this.#sessionToken = sessionToken
  }

  /** Prepare a request to close admission for a pack switch.
   * @param operationId - Switch UUID, reused for retries and release.
   * @param generation - Supervisor launch UUID.
   * @returns Request and verifier for frozen, busy or rejected.
   */
  freeze(operationId = '', generation = ''): FreezeRequest {
    return this.#request('freeze', operationId, generation)
  }

  /** Prepare a request to reopen admission for the operation holding it closed.
   * @param operationId - Current hold owner's UUID.
   * @param generation - Supervisor launch UUID.
   * @returns Request and verifier for released or rejected.
   */
  unfreeze(operationId = '', generation = ''): FreezeRequest {
    return this.#request('unfreeze', operationId, generation)
  }

  #request(action = '', operationId = '', generation = '') {
    if (typeof operationId !== 'string' || !uuid.test(operationId)
      || typeof generation !== 'string' || !uuid.test(generation)) throw new Error('Invalid Host control identity')
    const sessionToken = this.#sessionToken
    const body = `gis-admission-v1 ${++this.#sequence} ${action} ${operationId} ${generation}`
    const tag = createHmac('sha256', sessionToken).update(body).digest('hex')
    return {
      line: `${body} ${tag}\n`,
      readReply(line = '') {
        const match = /^gis-admission-reply-v1 (frozen|busy|released|rejected) ([0-9a-f]{64})$/u.exec(line)
        if (!match?.[2]) return
        const status = match[1]
        const expected = createHmac('sha256', sessionToken).update(`gis-admission-reply-v1 ${status} ${body}`).digest()
        if (!timingSafeEqual(expected, Buffer.from(match[2], 'hex'))) return
        if (status === 'rejected') return status
        if (action === 'freeze' && (status === 'frozen' || status === 'busy')) return status
        if (action === 'unfreeze' && status === 'released') return status
      },
    }
  }
}

// Importing the client in the supervisor must leave its fetch and control pipe alone.
if (process.execArgv.some((arg, i) => arg === '--import'
  && process.execArgv[i + 1]?.endsWith('/packages/gis/launcher-core/lib/bridge.js'))) {
  const session = process.env.GIS_SESSION_TOKEN
  const origin = process.env.DEEPSEEK_BASE_URL
  if (!session || !origin || !/^http:\/\/127\.0\.0\.1:\d+$/u.test(origin)) throw new Error('Missing proxy session')
  const send = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    const authorization = headers.get('authorization')
    const apiKey = headers.get('x-api-key')
    const bearer = /^Bearer[ \t]+([^\s,]+)$/iu
    const bearerToken = authorization?.match(bearer)?.[1]
    const hasSession = apiKey?.split(',').some(value => value.trim() === session)
      || authorization?.split(',').some(value => value.trim().match(bearer)?.[1] === session)
    if ((bearerToken !== undefined && apiKey !== null && bearerToken !== apiKey)
      || (hasSession && ((authorization !== null && bearerToken !== session) || (apiKey !== null && apiKey !== session)))) {
      return Response.json({ error: 'CONFLICTING_CREDENTIALS' }, { status: 401 })
    }
    if (!hasSession) return send(input, init)
    const url = input instanceof Request ? input.url : String(input)
    if (url !== origin + '/v1/messages') throw new Error('Proxy route refused')
    headers.delete('x-api-key')
    headers.set('authorization', 'Bearer ' + session)
    return send(input, { ...init, headers, redirect: 'error' })
  }

  // A closed supervisor pipe also requests shutdown on Windows, where kill() is abrupt.
  if (isMainThread) {
    process.stdin.once('end', () => {
      if (!process.emit('SIGTERM', 'SIGTERM')) process.exit(1)
    })
    process.stdin.resume()
    process.stdin.unref()
  }
}
