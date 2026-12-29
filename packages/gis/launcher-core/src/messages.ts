/** Verify Messages counters and forward only successful, bounded JSON or complete SSE frames. */
import { once } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { record, Refusal, units } from './common.ts'
import type { Usage } from './ledger.ts'
import type { WebSearch } from './pricing.ts'

/** Distinguish local tool schemas (including a local tool named web_search) from billable server tools.
 * @param tools - Messages tools array, if supplied.
 * @param model - Exact requested model ID.
 * @param policy - Host tariff and limit. Omission disables server search.
 * @returns A tariff bounded to the declared uses, or undefined for local tools alone.
 */
export function searchForTools(tools: unknown, model: string, policy?: WebSearch): WebSearch | undefined {
  if (tools === undefined) return
  if (!Array.isArray(tools)) throw new Refusal('INVALID_TOOLS')
  let search: WebSearch | undefined
  for (const value of tools) {
    const tool = record(value)
    if ((tool.type === undefined || tool.type === 'custom') && tool.max_uses === undefined) {
      record(tool.input_schema)
      continue
    }
    if (tool.type !== 'web_search_20250305' || tool.name !== 'web_search' || search
      || Object.keys(tool).some(key => !['type', 'name', 'max_uses'].includes(key))) {
      throw new Refusal('UNAPPROVED_SERVER_TOOL')
    }
    if (!policy) throw new Refusal('WEB_SEARCH_DISABLED', 403)
    if (policy.model !== model) throw new Refusal('CONFIGURE_SEARCH_TARIFF')
    const maxUses = units(tool.max_uses, 1)
    if (maxUses > policy.maxUses) throw new Refusal('SEARCH_LIMIT_EXCEEDED')
    search = { ...policy, maxUses }
  }
  return search
}

function searchCount(usage: Record<string, unknown>, search?: WebSearch, previous = 0) {
  const server = usage.server_tool_use
  if (!search) {
    if (server != null && typeof server === 'object' && 'web_search_requests' in server
      && server.web_search_requests !== 0) throw new Refusal('UNEXPECTED_SEARCH_USAGE', 502)
    return
  }
  if (server === undefined) return
  const count = units(record(server).web_search_requests, previous)
  if (count > search.maxUses) throw new Refusal('SEARCH_LIMIT_EXCEEDED', 502)
  return count
}

function usageOf(value: unknown, search?: WebSearch, previous?: number): Usage {
  const usage = usageRecord(value)
  const searchRequests = searchCount(usage, search, previous)
  try {
    return {
      prompt: units(units(usage.input_tokens) + units(usage.cache_read_input_tokens ?? 0)
        + units(usage.cache_creation_input_tokens ?? 0)),
      completion: units(usage.output_tokens),
      ...(searchRequests !== undefined && { searchRequests }),
    }
  } catch (error) {
    if (!(error instanceof Refusal)) throw error
    throw new Refusal('USAGE_MISSING', 502)
  }
}

const tokenFields = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']

function usageRecord(value: unknown): Record<string, unknown> {
  try {
    const usage = record(value)
    for (const key of tokenFields) {
      if (usage[key] !== undefined) units(usage[key])
    }
    return usage
  } catch (error) {
    if (!(error instanceof Refusal)) throw error
    throw new Refusal('USAGE_MISSING', 502)
  }
}

/** Complete JSON response with final token usage but no server tool counters. */
export class MissingSearchCount extends Refusal {
  /** Final token counts supplied by the provider. */
  readonly usage: Usage
  constructor(usage: Usage) {
    super('SEARCH_USAGE_UNKNOWN', 502)
    this.usage = usage
  }
}

// Match Messages error discriminants only. Provider prose and the rest of the body stay private.
function upstreamFailure(value: unknown): Refusal {
  const fields = (raw: unknown) => raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  const envelope = fields(value)
  const error = fields(envelope.error)
  const refused = [error.code, error.type, error.stop_reason, envelope.code, envelope.type, envelope.stop_reason, envelope.error]
    .some(field => typeof field === 'string' && ['refusal', 'content_filter', 'sensitive', 'model_refused'].includes(field.toLowerCase()))
  return new Refusal(refused ? 'MODEL_REFUSED' : 'UPSTREAM_ERROR', 502)
}

/** The terminal event stays private until the WAL settlement commits.
 * @param source - First response from the fixed upstream.
 * @param target - Authenticated host connection.
 * @param secret - Suppress echoed credentials.
 * @param stream - Requested response protocol.
 * @param signal - Cancels backpressure waits.
 * @param search - Hold search frames until the final cumulative charge is verified. Other streams relay progressively.
 * @returns Verified counters and final bytes.
 */
export async function relay(
  source: IncomingMessage, target: ServerResponse, secret: string, stream: boolean, signal: AbortSignal,
  search?: WebSearch,
): Promise<{ usage: Usage; tail: string }> {
  const failed = source.statusCode !== 200
  source.setEncoding('utf8')
  let buffer = ''
  let counters: Record<string, unknown> | undefined
  let usage: Usage | undefined
  let stop = ''
  let held = ''
  let searches: number | undefined
  function message(value: unknown) {
    const result = record(value)
    if (search && result.model !== search.model) throw new Refusal('SEARCH_MODEL_MISMATCH', 502)
    return result
  }
  target.setHeader('Content-Type', stream ? 'text/event-stream' : 'application/json')
  for await (const chunk of source) {
    if (typeof chunk !== 'string') throw new Refusal('UPSTREAM_REFUSED', 502)
    buffer += chunk
    if (held.length + buffer.length > 16 * 1024 * 1024) throw new Refusal('UPSTREAM_SIZE', 502)
    if (failed || !stream) continue
    for (;;) {
      const match = /\r?\n\r?\n/u.exec(buffer)
      if (!match) break
      const frame = buffer.slice(0, match.index + match[0].length)
      buffer = buffer.slice(frame.length)
      if (stop) throw new Refusal('INVALID_FRAME', 502)
      const lines = frame.split(/\r?\n/u)
      const errorFrame = lines.some(line => /^event: ?error$/u.test(line))
      const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n')
      const event = data ? record(JSON.parse(data)) : undefined
      if (errorFrame || event?.type === 'error') throw upstreamFailure(event)
      if (frame.includes(secret)) throw new Refusal('INVALID_FRAME', 502)
      if (event) {
        if (event.type === 'message_start') {
          if (counters) throw new Refusal('INVALID_START', 502)
          counters = usageRecord(message(event.message).usage)
          searches = searchCount(counters, search)
          // Only a delta can confirm billed output and final server tool use.
          delete counters.output_tokens
        }
        if (event.type === 'message_delta' && search && (!counters || !event.usage)) throw new Refusal('INVALID_FRAME', 502)
        if (event.type === 'message_delta' && counters && event.usage !== undefined) {
          const delta = usageRecord(event.usage)
          for (const key of tokenFields) {
            if (delta[key] !== undefined) counters[key] = delta[key]
          }
          counters.server_tool_use = delta.server_tool_use
          if (counters.output_tokens === undefined) {
            searches = searchCount(delta, search, searches) ?? searches
          } else {
            usage = usageOf(counters, search, searches)
            if (usage.searchRequests !== undefined) searches = usage.searchRequests
          }
        }
        if (event.type === 'message_stop') {
          stop = frame
          continue
        }
      }
      if (search) held += frame
      else if (!target.write(frame)) await once(target, 'drain', { signal })
    }
  }
  if (failed) throw upstreamFailure(JSON.parse(buffer))
  if (!source.complete && stream) throw new Refusal('UPSTREAM_SSE_TRUNCATED', 502)
  if (!source.complete || buffer.includes(secret)) throw new Refusal('INCOMPLETE', 502)
  if (!stream) {
    const raw = record(JSON.parse(buffer))
    if (raw.type === 'error' || 'error' in raw) throw upstreamFailure(raw)
    const reply = message(raw)
    if (reply.type !== 'message') throw new Refusal('INVALID_MESSAGE', 502)
    usage = usageOf(reply.usage, search)
    // A complete message identifies the missing counter. It supplies no independent fee ceiling.
    if (search && usage.searchRequests === undefined && reply.stop_reason === 'end_turn') {
      throw new MissingSearchCount(usage)
    }
  } else if (!stop || buffer.trim()) throw new Refusal('UPSTREAM_SSE_TRUNCATED', 502)
  if (!usage) throw new Refusal('USAGE_MISSING', 502)
  if (search && usage.searchRequests === undefined) throw new Refusal('SEARCH_USAGE_UNKNOWN', 502)
  return { usage, tail: stream ? held + stop : buffer }
}
