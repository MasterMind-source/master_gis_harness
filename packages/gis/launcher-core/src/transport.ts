/** The only production route is DeepSeek Messages over TLS, with a pinned public IPv4 address. */
import { lookup } from 'node:dns/promises'
import { request } from 'node:https'
import type { IncomingMessage } from 'node:http'
import { BlockList, isIPv4 } from 'node:net'
import { Refusal } from './common.ts'

const host = 'api.deepseek.com'
const excluded = new BlockList()
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3], ['168.63.129.16', 32],
] as const) excluded.addSubnet(ip, bits)

/** Reject mixed private/public DNS results before selecting an address.
 * @param addresses - A records of the fixed provider.
 * @returns A literal address to prevent a second lookup on connect.
 */
export function pin(addresses: string[]): string {
  const [first] = addresses
  if (!first || addresses.some(ip => !isIPv4(ip) || excluded.check(ip))) throw new Refusal('UNSAFE_ADDRESS', 502)
  return first
}

/** Trusted host transport. No caller-controlled URL, headers, agents or redirect handling.
 * @param body - Validated Messages request.
 * @param secret - Keyring result.
 * @param signal - Session lifetime and transport deadline.
 * @param beta - Reviewed DSH tool change extension.
 * @returns First HTTP response, including redirects for explicit rejection.
 */
export async function upstream(body: string, secret: string, signal: AbortSignal, beta: boolean): Promise<IncomingMessage> {
  const addresses = await lookup(host, { family: 4, all: true })
  const ip = pin(addresses.map(row => row.address))
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: ip, servername: host, rejectUnauthorized: true, agent: false, signal,
      method: 'POST', path: '/anthropic/v1/messages',
      headers: { host, 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': secret,
        ...(beta ? { 'anthropic-beta': 'mid-conversation-tool-changes-2026-07-01' } : {}) },
    }, resolve)
    req.on('error', reject)
    req.end(body)
  })
}
