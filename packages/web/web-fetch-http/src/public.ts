/**
 * Direct HTTPS retrieval for public resources. Each hop gets a new socket and a fresh address check.
 * @module @deepseek-ai/dsh-web-fetch-http/public
 */

import type { LookupAddress } from 'node:dns'
import type { IncomingMessage } from 'node:http'
import type { BlockList } from 'node:net'
import { deadline } from '@deepseek-ai/dsh-timeout'
import { WebError } from '@deepseek-ai/dsh-web'
import {
  assertPublicLimits, DEFAULT_MAX_REDIRECTS, DEFAULT_USER_AGENT, isRedirectStatus, redirectTarget,
  translateAbortOrNetwork, validateFetchUrl,
} from './policy.ts'

/** Limits for one anonymous GET, including all redirects. */
export interface PublicFetchOptions {
  /** Absolute HTTPS URL without credentials. */
  url: string
  /** Positive byte limit on the complete response body. */
  maxBytes: number
  /** Positive overall deadline in milliseconds, including DNS and body reads. */
  timeoutMs: number
  /** Optional caller cancellation in addition to the deadline. */
  signal?: AbortSignal | undefined
  /** Same-origin redirect budget, default 5. Zero disables redirects. */
  maxRedirects?: number
  /** Product identifier sent on each hop. Defaults to the provider's User-Agent. */
  userAgent?: string
}

/** Complete final response. Callers own MIME and file validation. */
export interface PublicFetchResult {
  finalUrl: string
  status: number
  /** Raw Content-Type header, or null when absent. */
  contentType: string | null
  /** Declared length, or null when absent. Use body.byteLength for the actual size. */
  contentLength: number | null
  body: Uint8Array
  /** Literal address pinned on the final hop. */
  resolvedIp: string
}

const fakeIpSubnet = ['198.18.0.0', 15] as const

const excludedIPv4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['168.63.129.16', 32],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24],
  ['192.168.0.0', 16], fakeIpSubnet, ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const

/** The URL parser converts dotted tails to hex and compresses at most one run of zero words. */
function ipv6Bytes(address: string): Buffer {
  const hex = new URL(`https://[${address}]/`).hostname.slice(1, -1)
  const [left = '', right = ''] = hex.split('::')
  const words = (part: string) => part ? part.split(':').map(word => word.padStart(4, '0')).join('') : ''
  const suffix = words(right)
  return Buffer.from(words(left).padEnd(32 - suffix.length, '0') + suffix, 'hex')
}

function publicIPv6(address: string, blocked: BlockList): boolean {
  if (address.includes('%')) return false
  const bytes = ipv6Bytes(address)
  const embeddedPublic = (offset: number, invert = false) => {
    const octets = Array.from(bytes.subarray(offset, offset + 4), byte => invert ? 255 - byte : byte)
    return !blocked.check(octets.join('.'))
  }
  const prefix = bytes.readUInt32BE()
  const middle = bytes.readBigUInt64BE(4)
  // IPv4-compatible, translated and well-known NAT64 prefixes.
  if (prefix === 0 && (middle === 0n || middle === 0xffff0000n)) return embeddedPublic(12)
  if (prefix === 0x0064ff9b && middle === 0n) return embeddedPublic(12)
  // Only global unicast (2000::/3), excluding documentation, benchmarking and ORCHID prefixes.
  if (prefix < 0x20000000 || prefix >= 0x40000000) return false
  if (prefix === 0x20010db8 || (prefix >= 0x3fff0000 && prefix < 0x3fff1000)) return false
  if (prefix === 0x20010002 || (prefix >= 0x20010010 && prefix < 0x20010030)) return false
  if (bytes.readUInt16BE() === 0x2002) return embeddedPublic(2) // 6to4 gateway
  if (prefix === 0x20010000) return embeddedPublic(4) && embeddedPublic(12, true) // Teredo server and inverted client
  return true
}

/** The system resolver cannot cancel a pending lookup. Discard its result when the deadline wins. */
async function resolveAll(host: string, signal: AbortSignal): Promise<LookupAddress[]> {
  const { lookup } = await import('node:dns/promises')
  signal.throwIfAborted()
  const aborted = Promise.withResolvers<never>()
  const cancel = () => { aborted.reject(signal.reason) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    return await Promise.race([lookup(host, { all: true, order: 'verbatim' }), aborted.promise])
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

async function requestHop(url: URL, userAgent: string, signal: AbortSignal, blocked: BlockList) {
  const { BlockList, isIP } = await import('node:net')
  const { request } = await import('node:https')
  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname
  const literal = isIP(host)
  const addresses = literal ? [{ address: host, family: literal }] : await resolveAll(host, signal)
  signal.throwIfAborted()
  const [first] = addresses
  const allPublic = addresses.every(({ address, family }) => {
    if (isIP(address) !== family) return false
    if (family === 4) return !blocked.check(address)
    return family === 6 && publicIPv6(address, blocked)
  })
  if (!first || !allPublic) {
    if (!literal) {
      const synthetic = new BlockList()
      synthetic.addSubnet(...fakeIpSubnet)
      if (addresses.some(({ address, family }) => isIP(address) === family && (
        family === 4 ? synthetic.check(address) : family === 6 && synthetic.check(address, 'ipv6')
      ))) {
        throw Object.assign(new WebError('Suspected proxy synthetic address. Stop retrying until the proxy DNS configuration is corrected.',
          'WEB_BLOCKED_URL'), { subcode: 'FAKE_IP_PROXY_DETECTED' as const })
      }
    }
    throw new WebError('public HTTPS requires exclusively public IP addresses', 'WEB_BLOCKED_URL')
  }

  // A literal socket destination prevents a second lookup. Keep the origin identity for Host and TLS.
  const resolvedIp = first.address
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request({
      hostname: resolvedIp, port: url.port || 443, path: url.pathname + url.search,
      servername: literal ? '' : host, rejectUnauthorized: true, agent: false, signal,
      headers: { host: url.host, 'user-agent': userAgent, 'accept-encoding': 'identity' },
    }, resolve)
    // Retain Node's header byte limit without silently discarding late Content-Encoding fields.
    req.maxHeadersCount = 0
    req.on('error', reject)
    req.end()
  })
  return { response, resolvedIp }
}

async function readBytes(response: IncomingMessage, maxBytes: number) {
  const declared = response.headers['content-length']
  const contentLength = declared === undefined ? null : Number(declared)
  const tooLarge = () => new WebError(`response exceeds the maximum of ${maxBytes} bytes`, 'WEB_FETCH_TOO_LARGE')
  if (contentLength !== null && contentLength > maxBytes) throw tooLarge()
  const chunks: Uint8Array[] = []
  let total = 0
  // IncomingMessage emits bytes until a caller selects a text encoding.
  for await (const chunk of response as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength
    if (total > maxBytes) throw tooLarge()
    chunks.push(chunk)
  }
  if (!response.complete || (contentLength !== null && contentLength !== total)) {
    throw new WebError('incomplete HTTPS response', 'WEB_PROVIDER_ERROR')
  }
  return { contentLength, body: Buffer.concat(chunks, total) }
}

/**
 * Fetch a complete identity-encoded 2xx body over direct HTTPS, bypassing proxies. All DNS answers
 * must be public on every same-origin hop. IPv4-mapped IPv6 addresses are blocked.
 * The first validated address is pinned for that hop.
 * @param options - URL, byte and time limits, and optional redirect and cancellation controls.
 * @returns Final response metadata and bytes. No partial body is returned on failure.
 * @throws WebError on policy, transport, size, cancellation or timeout failure. DNS answers in the proxy
 * synthetic address range use `WEB_BLOCKED_URL` with subcode `FAKE_IP_PROXY_DETECTED`. Invalid limits throw RangeError.
 */
export async function fetchPublicBytes(options: PublicFetchOptions): Promise<PublicFetchResult> {
  const { url, maxBytes, timeoutMs, signal, maxRedirects = DEFAULT_MAX_REDIRECTS, userAgent = DEFAULT_USER_AGENT } = options
  assertPublicLimits(maxBytes, timeoutMs, maxRedirects)
  using d = deadline(signal, timeoutMs, 'WEB_FETCH_TIMEOUT')
  try {
    d.signal.throwIfAborted()
    let current = validateFetchUrl(url)
    if (current.protocol !== 'https:') throw new WebError('public fetch requires HTTPS', 'WEB_INVALID_URL')
    const { BlockList } = await import('node:net')
    const blocked = new BlockList()
    for (const [ip, bits] of excludedIPv4) blocked.addSubnet(ip, bits)

    for (let followed = 0; ; followed++) {
      const { response, resolvedIp } = await requestHop(current, userAgent, d.signal, blocked)
      try {
        const status = response.statusCode ?? 0
        const encoding = response.headers['content-encoding']
        if (encoding !== undefined && encoding.trim().toLowerCase() !== 'identity') {
          throw new WebError('public fetch requires identity Content-Encoding', 'WEB_UNSUPPORTED_CONTENT_TYPE')
        }
        const transfer = response.headers['transfer-encoding']
        if (transfer !== undefined && transfer.toLowerCase() !== 'chunked') {
          throw new WebError('unsupported HTTPS transfer encoding', 'WEB_UNSUPPORTED_CONTENT_TYPE')
        }
        if (isRedirectStatus(status)) {
          current = redirectTarget(current, status, response.headers.location ?? null, followed, maxRedirects)
          continue
        }
        if (status < 200 || status >= 300) throw new WebError(`public fetch failed with HTTP ${status}`, 'WEB_PROVIDER_ERROR')
        const bytes = await readBytes(response, maxBytes)
        d.signal.throwIfAborted()
        return { finalUrl: current.href, status, contentType: response.headers['content-type'] ?? null, resolvedIp, ...bytes }
      } finally {
        response.destroy()
      }
    }
  } catch (error: unknown) {
    if (!d.signal.aborted && error instanceof WebError) throw error
    throw translateAbortOrNetwork(error, d.signal)
  }
}
