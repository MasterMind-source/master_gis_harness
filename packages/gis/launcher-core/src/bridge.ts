/** Loaded in the trusted DSH process only. Translate its API-key adapter to loopback Bearer auth. */
import { isMainThread } from 'node:worker_threads'

const session = process.env.GIS_SESSION_TOKEN
const origin = process.env.DEEPSEEK_BASE_URL
if (!session || !origin || !/^http:\/\/127\.0\.0\.1:\d+$/u.test(origin)) throw new Error('Missing proxy session')
const send = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
  if (headers.get('x-api-key') !== session) return send(input, init)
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
