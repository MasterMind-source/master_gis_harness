/**
 * Direct HTTPS retrieval for public resources. Each hop gets a new socket and a fresh address check.
 * @module @deepseek-ai/dsh-web-fetch-http/public
 */

import type { LookupAddress } from 'node:dns'
import type { IncomingMessage } from 'node:http'
import type { BlockList } from 'node:net'
import { deadline, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { WebError } from '@deepseek-ai/dsh-web'
import { resolveDoh } from './doh.ts'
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
  /** Cloudflare DoH IP (1.1.1.1 or 1.0.0.1). Defaults to DSH_DOH_BOOTSTRAP_IP, then 1.1.1.1. */
  dohBootstrapIp?: string | undefined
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

class SyntheticAddressError extends WebError {
  readonly subcode = 'FAKE_IP_PROXY_DETECTED'

  constructor() {
    super('Suspected proxy synthetic address. Stop retrying until the proxy DNS configuration is corrected.', 'WEB_BLOCKED_URL')
  }
}

async function resolveDestination(host: string, signal: AbortSignal, blocked: BlockList, bootstrapIp: string | undefined) {
  const { BlockList, isIP } = await import('node:net')
  const literal = isIP(host)
  const addresses = literal ? [{ address: host, family: literal }] : await resolveAll(host, signal)
  signal.throwIfAborted()
  const isPublic = ({ address, family }: LookupAddress) => {
    if (isIP(address) !== family) return false
    if (family === 4) return !blocked.check(address)
    return family === 6 && publicIPv6(address, blocked)
  }
  if (addresses[0] && addresses.every(isPublic)) return addresses[0].address

  const synthetic = new BlockList()
  synthetic.addSubnet(...fakeIpSubnet)
  synthetic.addSubnet('2001:2::', 48, 'ipv6')
  const isSynthetic = ({ address, family }: LookupAddress) => isIP(address) === family && !address.includes('%') && (
    family === 4 ? synthetic.check(address) : family === 6 && synthetic.check(address, 'ipv6')
  )
  if (literal || !addresses.some(isSynthetic)) {
    throw new WebError('public HTTPS requires exclusively public IP addresses', 'WEB_BLOCKED_URL')
  }
  if (!addresses.every(isSynthetic)) throw new SyntheticAddressError()

  try {
    return await resolveDoh(host, bootstrapIp, async (url, ip, maxBytes) => {
      const response = await requestPinned(url, ip, { accept: 'application/dns-json' }, signal)
      try {
        if (response.statusCode !== 200) throw new SyntheticAddressError()
        checkEncoding(response)
        return (await readBytes(response, maxBytes)).body
      } finally {
        response.destroy()
      }
    }, isPublic)
  } catch (_error: unknown) {
    // Resolver diagnostics may contain the queried name or addresses.
    throw new SyntheticAddressError()
  }
}

// A literal socket destination prevents a second lookup. Keep the URL identity for Host and TLS.
async function requestPinned(url: URL, ip: string, headers: Record<string, string>, signal: AbortSignal) {
  const { request } = await import('node:https')
  const { isIP } = await import('node:net')
  signal.throwIfAborted()
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = request({
      hostname: ip, port: url.port || 443, path: url.pathname + url.search,
      servername: url.hostname.startsWith('[') || isIP(url.hostname) ? '' : url.hostname,
      rejectUnauthorized: true, agent: false, signal,
      headers: { host: url.host, 'accept-encoding': 'identity', ...headers },
    }, resolve)
    // Retain Node's header byte limit without silently discarding late Content-Encoding fields.
    req.maxHeadersCount = 0
    req.on('error', reject)
    req.end()
  })
}

function checkEncoding(response: IncomingMessage) {
  const encoding = response.headers['content-encoding']
  if (encoding !== undefined && encoding.trim().toLowerCase() !== 'identity') {
    throw new WebError('public fetch requires identity Content-Encoding', 'WEB_UNSUPPORTED_CONTENT_TYPE')
  }
  const transfer = response.headers['transfer-encoding']
  if (transfer !== undefined && transfer.toLowerCase() !== 'chunked') {
    throw new WebError('unsupported HTTPS transfer encoding', 'WEB_UNSUPPORTED_CONTENT_TYPE')
  }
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
 * Fetch a complete identity-encoded 2xx body over direct HTTPS, bypassing proxies. Only an entirely
 * synthetic system answer permits sending a public hostname to Cloudflare for A and AAAA inspection.
 * Each same-origin hop requires exclusively public destinations and pins the first validated address.
 * IPv4-mapped IPv6 addresses are never destinations.
 * @param options - URL, byte and time limits, and optional redirect and cancellation controls.
 * @returns Final response metadata and bytes. No partial body is returned on failure.
 * @throws WebError on policy, transport, size, cancellation or timeout failure. Mixed synthetic answers and
 * failed DoH lookups (including timeout) use `WEB_BLOCKED_URL` with subcode `FAKE_IP_PROXY_DETECTED`.
 * Invalid limits throw RangeError.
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
      const host = current.hostname.startsWith('[') ? current.hostname.slice(1, -1) : current.hostname
      const resolvedIp = await resolveDestination(host, d.signal, blocked, options.dohBootstrapIp)
      const response = await requestPinned(current, resolvedIp, { 'user-agent': userAgent }, d.signal)
      try {
        const status = response.statusCode ?? 0
        checkEncoding(response)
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
    if (error instanceof SyntheticAddressError && timeoutOf(d.signal, 'WEB_FETCH_TIMEOUT')) throw error
    if (!d.signal.aborted && error instanceof WebError) throw error
    throw translateAbortOrNetwork(error, d.signal)
  }
}
