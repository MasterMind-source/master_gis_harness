/** Verify Messages counters and forward only successful, bounded JSON or complete SSE frames. */
import { once } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { record, Refusal, units } from './common.ts'
import type { Usage } from './ledger.ts'

function usageOf(value: unknown): Usage {
  const usage = record(value)
  return {
    prompt: units(units(usage.input_tokens) + units(usage.cache_read_input_tokens ?? 0)
      + units(usage.cache_creation_input_tokens ?? 0)),
    completion: units(usage.output_tokens),
  }
}

/** The terminal event stays private until the WAL settlement commits.
 * @param source - First response from the fixed upstream.
 * @param target - Authenticated host connection.
 * @param secret - Suppress echoed credentials.
 * @param stream - Requested response protocol.
 * @param signal - Cancels backpressure waits.
 * @returns Verified counters and final bytes.
 */
export async function relay(
  source: IncomingMessage, target: ServerResponse, secret: string, stream: boolean, signal: AbortSignal,
): Promise<{ usage: Usage; tail: string }> {
  if (source.statusCode !== 200) throw new Refusal('UPSTREAM_REFUSED', 502)
  source.setEncoding('utf8')
  let buffer = ''
  let start: Record<string, unknown> | undefined
  let usage: Usage | undefined
  let stop = ''
  target.setHeader('Content-Type', stream ? 'text/event-stream' : 'application/json')
  for await (const chunk of source) {
    if (typeof chunk !== 'string') throw new Refusal('UPSTREAM_REFUSED', 502)
    buffer += chunk
    if (buffer.length > 16 * 1024 * 1024) throw new Refusal('UPSTREAM_SIZE', 502)
    if (!stream) continue
    for (;;) {
      const match = /\r?\n\r?\n/u.exec(buffer)
      if (!match) break
      const frame = buffer.slice(0, match.index + match[0].length)
      buffer = buffer.slice(frame.length)
      if (stop || frame.includes(secret)) throw new Refusal('INVALID_FRAME', 502)
      const data = frame.split(/\r?\n/u).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n')
      if (data) {
        const event = record(JSON.parse(data))
        if (event.type === 'error') throw new Refusal('UPSTREAM_ERROR', 502)
        if (event.type === 'message_start') {
          if (start) throw new Refusal('INVALID_START', 502)
          start = record(record(event.message).usage)
        }
        if (event.type === 'message_delta' && start && event.usage) {
          const delta = record(event.usage)
          usage = usageOf({ ...start, ...delta, output_tokens: delta.output_tokens })
        }
        if (event.type === 'message_stop') {
          stop = frame
          continue
        }
      }
      if (!target.write(frame)) await once(target, 'drain', { signal })
    }
  }
  if (!source.complete || buffer.includes(secret)) throw new Refusal('INCOMPLETE', 502)
  if (!stream) {
    const reply = record(JSON.parse(buffer))
    if (reply.type !== 'message') throw new Refusal('INVALID_MESSAGE', 502)
    return { usage: usageOf(reply.usage), tail: buffer }
  }
  if (!usage || !stop || buffer.trim()) throw new Refusal('INCOMPLETE', 502)
  return { usage, tail: stop }
}
