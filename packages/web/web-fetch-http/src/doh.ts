/**
 * Cloudflare DNS JSON for public hostnames with synthetic system answers.
 * @module @deepseek-ai/dsh-web-fetch-http/doh
 */

import type { LookupAddress } from 'node:dns'

const resolver = 'cloudflare-dns.com'
const maxBodyBytes = 16 * 1024
const maxRecords = 32
const maxAliases = 5
const privateSuffixes = new Set([
  'alt', 'arpa', 'corp', 'example', 'home', 'internal', 'intranet', 'invalid', 'lan', 'local',
  'localdomain', 'localhost', 'onion', 'private', 'test',
])

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid public DNS lookup')
}

function publicName(value: unknown): string {
  requireValid(typeof value === 'string' && /^[a-zA-Z0-9.-]+$/.test(value))
  const name = value.toLowerCase().replace(/\.$/, '')
  const labels = name.split('.')
  const suffix = labels.at(-1)
  requireValid(name.length <= 253 && labels.length > 1 && suffix && !privateSuffixes.has(suffix))
  requireValid(/^(?:[a-z]{2,63}|xn--[a-z0-9-]+)$/.test(suffix))
  requireValid(labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))
  return name
}

function fields(value: unknown): asserts value is Record<string, unknown> {
  requireValid(typeof value === 'object' && value !== null && !Array.isArray(value))
}

function publicAddress(data: unknown, type: 1 | 28, isPublic: (record: LookupAddress) => boolean): LookupAddress {
  requireValid(typeof data === 'string')
  const record = { address: data, family: type === 1 ? 4 : 6 }
  requireValid(isPublic(record))
  return record
}

function isNegativeSoa(name: unknown, data: unknown, target: string): boolean {
  if (typeof name !== 'string' || typeof data !== 'string') return false
  const zone = name.toLowerCase().replace(/\.$/, '')
  if (target !== zone && !target.endsWith('.' + zone)) return false
  const [, , ...numbers] = data.trim().split(/\s+/u)
  return numbers.length === 5 && numbers.every(value => /^[0-9]+$/.test(value) && Number(value) <= 0xFFFF_FFFF)
}

function parseAnswers(
  bytes: Uint8Array, host: string, type: 1 | 28, isPublic: (record: LookupAddress) => boolean,
): LookupAddress[] {
  const result: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  fields(result)
  const { Status, TC, Question, Answer = [], Authority = [] } = result
  requireValid(Status === 0 && TC === false && Array.isArray(Question) && Question.length === 1)
  const question: unknown = Question[0]
  fields(question)
  requireValid(question.type === type && publicName(question.name) === host)
  requireValid(Array.isArray(Answer) && Array.isArray(Authority) && Answer.length + Authority.length <= maxRecords)

  const aliases = new Map<string, string>()
  const addresses: LookupAddress[] = []
  let owner: string | undefined
  const records: readonly unknown[] = Answer
  for (const item of records) {
    fields(item)
    const name = publicName(item.name)
    if (item.type === 5) {
      requireValid(!aliases.has(name) && aliases.size < maxAliases)
      aliases.set(name, publicName(item.data))
    } else {
      requireValid(item.type === type && (owner === undefined || owner === name))
      addresses.push(publicAddress(item.data, type, isPublic))
      owner = name
    }
  }

  const visited = new Set<string>()
  let target = host
  while (true) {
    const next = aliases.get(target)
    if (next === undefined) break
    requireValid(target !== owner && !visited.has(target))
    visited.add(target)
    target = next
  }
  requireValid(visited.size === aliases.size && (owner === undefined || target === owner))

  let negativeSoa = false
  const authority: readonly unknown[] = Authority
  for (const item of authority) {
    fields(item)
    if (item.type === 1 || item.type === 28) publicAddress(item.data, item.type, isPublic)
    if (item.type === 6 && isNegativeSoa(item.name, item.data, target)) negativeSoa = true
  }
  requireValid(owner !== undefined || aliases.size === 0 || negativeSoa)
  return addresses
}

/**
 * Inspect both families before returning any destination. An addressless CNAME chain needs an SOA for its terminal name or ancestor.
 * @param hostname - Nonliteral system lookup name.
 * @param bootstrapIp - Cloudflare address override, defaulting to DSH_DOH_BOOTSTRAP_IP or 1.1.1.1.
 * @param get - Pinned HTTPS GET sharing the originating fetch deadline and rejecting redirects.
 * @param isPublic - Destination policy shared with the system resolver.
 * @returns First public IP after both replies pass inspection. Rejects if both families are empty.
 */
export async function resolveDoh(
  hostname: string, bootstrapIp: string | undefined,
  get: (url: URL, ip: string, maxBytes: number) => Promise<Uint8Array>,
  isPublic: (record: LookupAddress) => boolean,
): Promise<string> {
  const host = publicName(hostname)
  const ip = bootstrapIp ?? process.env.DSH_DOH_BOOTSTRAP_IP ?? '1.1.1.1'
  requireValid(ip === '1.1.1.1' || ip === '1.0.0.1')
  const addresses: LookupAddress[] = []
  for (const type of [1, 28] as const) {
    const url = new URL(`https://${resolver}/dns-query`)
    url.searchParams.set('name', host)
    url.searchParams.set('type', type === 1 ? 'A' : 'AAAA')
    const bytes = await get(url, ip, maxBodyBytes)
    addresses.push(...parseAnswers(bytes, host, type, isPublic))
  }
  const [first] = addresses
  requireValid(first)
  return first.address
}
