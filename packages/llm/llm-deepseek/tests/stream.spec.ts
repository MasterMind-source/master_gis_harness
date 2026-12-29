/** Protocol invariants at JSON/SSE boundaries, including partial and failed responses. */
import { describe, expect, it } from 'vitest'
import { ToolNames } from '../src/tool-names.ts'
import { translate } from '../src/translate.ts'
import { parseSse } from '../src/sse.ts'
import { providerError } from '../src/transport.ts'
import { assemble, chunks, end, events, MODEL, sse, start, textEvents } from './helpers.ts'

const readNames = new ToolNames([{ name: 'read', description: '', parameters: {} }], [])

describe('Messages stream', () => {
  it.each([
    ['private-wire-name', 'unknown-wire-name'],
    ['dshx_private', 'invalid-wire-name'],
    ['dshx_forged_' + '0'.repeat(32), 'unknown-encoded-name'],
  ])('drains counters for a rejected %s without emitting tool content', async (name, bucket) => {
    const input = { argument: 'private-tool-argument' }
    const stream = translate(events([start,
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call', name, input } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
      { type: 'content_block_stop', index: 0 }, ...end('tool_use'),
    ]), MODEL, readNames)
    await expect(stream.next()).resolves.toEqual({ done: false, value: { type: 'usage', usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17 } } })
    const rejection = stream.next()
    await expect(rejection).rejects.toMatchObject({
      code: 'UNKNOWN_OR_INACTIVE_TOOL', message: `DeepSeek Messages returned an unknown or inactive tool (${bucket})`,
    })
    await expect(rejection).rejects.not.toHaveProperty('cause')
  })

  it('retains partial usage when a stream ends after an inactive tool', async () => {
    const names = new ToolNames([{ name: 'inactive-private', description: '', parameters: {}, deferLoading: true }], [])
    const stream = translate(events([start,
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'inactive-private' } },
      { type: 'message_delta', usage: { output_tokens: 3, cache_read_input_tokens: 4 } },
    ]), MODEL, names)
    await expect(stream.next()).resolves.toMatchObject({ value: { type: 'usage', usage: { inputTokens: 12, outputTokens: 3, cacheReadTokens: 4, totalTokens: 19 } } })
    await expect(stream.next()).rejects.toMatchObject({ code: 'STREAM_CLOSED' })
  })

  it('streams text already present in the starting block', async () => {
    const result = await chunks(translate(events([start, { ...textEvents[1], content_block: { type: 'text', text: 'initial' } }, textEvents[3]!, ...end()]), MODEL, readNames))
    expect(result).toContainEqual({ type: 'text-delta', index: 0, text: 'initial' })
    expect(providerError({ error: { code: 'insufficient_balance' } }, 400)).toMatchObject({ code: 'QUOTA' })
  })

  it('emits first-seen blocks, raw tool JSON and cumulative disjoint usage before finish', async () => {
    const values = [
      { ...start, message: { usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 30, cache_creation_input_tokens: 7 } } },
      { type: 'content_block_start', index: 4, content_block: { type: 'thinking', thinking: 'first', signature: '' } },
      { type: 'content_block_delta', index: 4, delta: { type: 'thinking_delta', thinking: ' thought' } },
      { type: 'content_block_delta', index: 4, delta: { type: 'signature_delta', signature: 'sig' } },
      { type: 'content_block_delta', index: 4, delta: { type: 'signature_delta', signature: 'nature' } },
      { type: 'content_block_stop', index: 4 },
      { type: 'content_block_start', index: 9, content_block: { type: 'tool_use', id: 'call_1', name: 'read', input: {} } },
      { type: 'content_block_delta', index: 9, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
      { type: 'content_block_delta', index: 9, delta: { type: 'input_json_delta', partial_json: ' "a"}' } },
      { type: 'content_block_stop', index: 9 },
      { type: 'message_delta', delta: {}, usage: { output_tokens: 3 } },
      ...end('tool_use'),
    ]
    const result = await assemble(translate(events(values), MODEL, readNames))
    expect(result.message.content).toEqual([{ type: 'reasoning', text: 'first thought' }, { type: 'tool-call', id: 'call_1', name: 'read', arguments: '{"path": "a"}' }])
    expect(result.output.at(-2)).toEqual({ type: 'usage', usage: { inputTokens: 12, outputTokens: 5, cacheReadTokens: 30, cacheWriteTokens: 7, totalTokens: 54 } })
    expect(result.output.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' }, replayState: { blocks: [{ type: 'reasoning', signature: 'signature' }, { type: 'tool-call' }] } })
    expect(result.output.filter(chunk => chunk.type === 'block-start').map(chunk => chunk.index)).toEqual([0, 1])
  })

  it.each(['end_turn', 'stop_sequence'])('maps %s and ignores forward-compatible envelope events', async (reason) => {
    const result = await chunks(translate(events([start, { type: 'future_event' }, ...textEvents.slice(1, 4), ...end(reason)]), MODEL, readNames))
    expect(result.at(-1)).toMatchObject({ reason: { kind: 'stop' } })
  })

  it.each([{}, { key: 'initial' }])('preserves initial tool input %j without JSON deltas', async (input) => {
    const result = await assemble(translate(events([start,
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'a', name: 'read', input } },
      { type: 'content_block_stop', index: 0 }, ...end('tool_use')]), MODEL, readNames))
    expect(result.message.content[0]).toMatchObject({ arguments: JSON.stringify(input) })
  })

  it.each(['length', 'max_tokens'])('preserves signature-only thinking and prunes truncated tools and replay entries for %s', async (reason) => {
    const result = await assemble(translate(events([start,
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'opaque' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'a', name: 'read', input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{' } },
      { type: 'content_block_stop', index: 1 }, ...end(reason)]), MODEL, readNames))
    expect(result.message.content).toEqual([{ type: 'reasoning', text: '' }])
    expect(result.message.source.replayState).toMatchObject({ blocks: [{ type: 'reasoning', signature: 'opaque' }] })
  })

  it.each([
    [start, start],
    [textEvents[1]],
    [start, { ...textEvents[1], index: -1 }],
    [start, textEvents[1], textEvents[1]],
    [start, { type: 'content_block_stop', index: 0 }],
    [start, textEvents[1], textEvents[3], textEvents[3]],
    [start, { ...textEvents[1], content_block: { type: 'text', text: 2 } }],
    [start, textEvents[1], { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'bad' } }],
    [start, { type: 'message_stop' }],
    [start, textEvents[1], ...end()],
    [start, { type: 'message_delta', delta: {}, usage: { input_tokens: -1 } }],
    [start, { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, textEvents[1]],
    [start, { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: '', name: 'read', input: {} } }, ...end('tool_use')],
    [start, { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'x', name: 'read', input: [] } }, ...end('tool_use')],
  ])('rejects malformed event ordering or fields %#', async (...values) => {
    await expect(chunks(translate(events(values as Record<string, unknown>[]), MODEL, readNames))).rejects.toMatchObject({ code: 'MALFORMED_RESPONSE' })
  })

  it.each(['{', '[]'])('refuses completed non-object tool JSON %s without repairing it', async (partial_json) => {
    await expect(chunks(translate(events([start,
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'a', name: 'read', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json } },
      { type: 'content_block_stop', index: 0 }, ...end('tool_use')]), MODEL, readNames))).rejects.toMatchObject({ code: partial_json === '{' ? 'MALFORMED_TOOL_ARGS_JSON' : 'MALFORMED_RESPONSE' })
  })

  it('refuses unsupported response content, empty responses and premature EOF', async () => {
    await expect(chunks(translate(events([start, { type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data: 'x' } }]), MODEL, readNames))).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })
    await expect(chunks(translate(events([start, ...end()]), MODEL, readNames))).rejects.toMatchObject({ code: 'EMPTY_RESPONSE' })
    await expect(chunks(translate(events(textEvents.slice(0, -1)), MODEL, readNames))).rejects.toMatchObject({ code: 'STREAM_CLOSED' })
  })
})

describe('SSE framing and provider failures', () => {
  async function read(text: string, bytewise = false, names = readNames) {
    const bytes = new TextEncoder().encode(text)
    let offset = 0
    const body = new ReadableStream<Uint8Array<ArrayBuffer>>({ pull(controller) {
      if (offset === bytes.length) { controller.close(); return }
      const end = bytewise ? offset + 1 : bytes.length
      controller.enqueue(bytes.slice(offset, end)); offset = end
    } })
    let activity = 0
    const result = await chunks(translate(parseSse(body, () => { activity++ }), MODEL, names))
    return { result, activity }
  }
  const toolStart = (name: string, input: unknown = {}) => ({
    type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call', name, input },
  })
  const toolStop = { type: 'content_block_stop', index: 0 }
  const finalUsage = { type: 'usage', usage: {
    inputTokens: 12, outputTokens: 9, cacheReadTokens: 4, cacheWriteTokens: 2, totalTokens: 27,
  } }
  const terminalErrors = [
    ['refusal', 'MODEL_REFUSED'], ['content_filter', 'MODEL_REFUSED'], ['pause_turn', 'PAUSE_TURN'],
    ['model_context_window_exceeded', 'CONTEXT_WINDOW_EXCEEDED'], ['private-future-reason', 'UNKNOWN_STOP_REASON'],
  ]

  it.each([
    ['end_turn', 'stop'], ['stop_sequence', 'stop'], ['tool_use', 'tool-calls'],
    ['max_tokens', 'max-tokens'], ['length', 'max-tokens'],
  ])('settles %s once after the last cumulative counters', async (wire, kind) => {
    const content = wire === 'tool_use' ? [toolStart('read'), toolStop] : textEvents.slice(1, 4)
    const { result } = await read(sse([start, ...content,
      { type: 'message_delta', delta: {}, usage: { cache_read_input_tokens: 4, output_tokens: 3 } },
      end(wire)[0], { type: 'message_delta', delta: {}, usage: { output_tokens: 9, cache_creation_input_tokens: 2 } },
      { type: 'message_stop' }, { type: 'message_stop' },
    ]))
    expect(result.filter(chunk => chunk.type === 'usage' || chunk.type === 'finish')).toEqual([
      finalUsage, expect.objectContaining({ type: 'finish', reason: { kind } }),
    ])
  })

  it.each(terminalErrors)('keeps a content-free %s distinct from an empty success', async (wire, code) => {
    const { result } = await read(sse([start, ...end(wire)]))
    expect(result).toMatchObject([
      { type: 'usage', usage: { totalTokens: 17 } }, { type: 'finish', reason: { kind: 'error', failure: { code } } },
    ])
  })

  it.each(terminalErrors)('drains %s after an unknown tool and ignores later content and success', async (wire, code) => {
    const { result } = await read(sse([start, toolStart('private-tool'), toolStop,
      { type: 'message_delta', delta: { stop_reason: wire }, usage: { output_tokens: 3, cache_read_input_tokens: 4 } },
      toolStart('read'), toolStop, end('tool_use')[0],
      { type: 'message_delta', usage: { output_tokens: 9, cache_creation_input_tokens: 2 } },
      { type: 'message_stop' }, { type: 'message_stop' },
    ]))
    expect(result).toMatchObject([finalUsage, { type: 'finish', reason: { kind: 'error', failure: { code } } }])
    expect(result.at(-1)).not.toHaveProperty('replayState')
    expect(JSON.stringify(result)).not.toContain('private-')
  })

  it.each(terminalErrors)('prioritizes %s over malformed completed tool JSON', async (wire, code) => {
    const { result } = await read(sse([start, toolStart('read'),
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{' } },
      toolStop, end('tool_use')[0], ...end(wire),
    ]))
    expect(result.slice(-2)).toMatchObject([
      { type: 'usage', usage: { totalTokens: 17 } }, { type: 'finish', reason: { kind: 'error', failure: { code } } },
    ])
  })

  it.each([
    [toolStart('read', [])],
    [toolStart('read'), { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: 1 } }],
    [toolStart('read')],
  ])('keeps refusal despite malformed or open tool input and conflicting terminal deltas %#', async (...content) => {
    const { result } = await read(sse([start, ...content, end('mystery')[0], end('refusal')[0],
      end('refusal')[0], end('model_context_window_exceeded')[0], ...end('end_turn')]))
    expect(result.filter(chunk => chunk.type === 'finish')).toMatchObject([
      { reason: { kind: 'error', failure: { code: 'MODEL_REFUSED' } } },
    ])
  })

  it.each(['refusal', 'mystery', 'tool_use'])('reports EOF before message_stop despite %s', async (wire) => {
    await expect(read(sse([start, toolStart('missing'), end(wire)[0]]))).rejects.toMatchObject({ code: 'STREAM_CLOSED' })
  })

  it.each([{ type: 'refusal' }, { code: 'content_filter' }, { code: 'sensitive' }])('recognizes a structured SSE error %j', async (error) => {
    const { result } = await read(sse([start, toolStart('missing'), end('tool_use')[0],
      { type: 'error', error: { ...error, message: 'private details' } },
    ]))
    expect(result).toMatchObject([
      { type: 'usage', usage: { totalTokens: 17 } }, { type: 'finish', reason: { kind: 'error', failure: { code: 'MODEL_REFUSED' } } },
    ])
    expect(JSON.stringify(result)).not.toContain('private details')
  })

  it('decodes both tool starts before emitting bytewise SSE with split JSON and signed thinking', async () => {
    const tools = ['raster.clip_by_polygon', 'io.convert'].map(name => ({ name, parameters: {}, description: '' }))
    const names = new ToolNames(tools, [])
    const { result } = await read(sse([start,
      { type: 'content_block_start', index: 5, content_block: { type: 'thinking', thinking: 'plan', signature: 'signed' } },
      { type: 'content_block_stop', index: 5 },
      ...tools.flatMap(({ name }, index) => [
        { type: 'content_block_start', index, content_block: { type: 'tool_use', id: 'call.' + String(index), name: names.encode(name), input: {} } },
        ...['{"path":', '"图"}'].map(partial_json => ({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } })),
        { type: 'content_block_stop', index },
      ]), ...end('tool_use'),
    ]), true, names)
    for (const [index, { name }] of tools.entries()) {
      const id = 'call.' + String(index)
      expect(result).toContainEqual({ type: 'tool-call-delta', index: index + 1, id, name, argumentsDelta: '' })
      expect(result).toContainEqual({ type: 'block-end', index: index + 1, block: { type: 'tool-call', id, name, arguments: '{"path":"图"}' } })
    }
    expect(result.at(-1)).toMatchObject({ replayState: {
      response: { kind: 'deepseek-messages', model: MODEL, version: 1 },
      blocks: [{ type: 'reasoning', signature: 'signed' }, { type: 'tool-call' }, { type: 'tool-call' }],
    } })
    expect(JSON.stringify(result)).not.toContain('dshx_')
  })
  it('frames UTF-8 split at every byte and counts comments and ping as transport activity', async () => {
    const result = await read(`\uFEFF: heartbeat\r\n\r\n${sse([{ type: 'ping' }, ...textEvents]).replaceAll('\n', '\r\n')}`, true)
    expect(result.result).toContainEqual({ type: 'text-delta', index: 0, text: 'Hello 世界' })
    expect(result.activity).toBe(textEvents.length + 2)
  })
  it.each(['data: not-json\n\n', 'data: []\n\n', 'event: ping\ndata: {"type":"other"}\n\n', 'data: {}\n\n'])('rejects malformed SSE %#', async (text) => {
    await expect(read(text)).rejects.toMatchObject({ code: 'MALFORMED_RESPONSE' })
  })
  it('does not flush an unterminated terminal event', async () => {
    await expect(read(sse(textEvents).trimEnd())).rejects.toMatchObject({ code: 'STREAM_CLOSED' })
  })
  it('normalizes in-band overloads', async () => {
    await expect(read(sse([{ type: 'error', error: { type: 'overloaded_error', message: 'busy' } }]))).rejects.toMatchObject({ code: 'SERVER' })
  })
  it.each([
    [401, {}, 'AUTH'], [403, {}, 'AUTH'], [402, {}, 'QUOTA'], [429, {}, 'RATE_LIMIT'],
    [400, {}, 'INVALID_REQUEST'], [413, {}, 'INVALID_REQUEST'], [503, {}, 'SERVER'], [404, {}, 'HTTP_404'],
    [undefined, { type: 'authentication_error' }, 'AUTH'], [undefined, { type: 'rate_limit_error' }, 'RATE_LIMIT'],
    [undefined, { type: 'invalid_request_error' }, 'INVALID_REQUEST'], [undefined, {}, 'SERVER'],
    [400, { message: 'maximum context length exceeded' }, 'CONTEXT_WINDOW_EXCEEDED'],
    [400, { message: 'insufficient balance' }, 'QUOTA'],
    [400, { message: 'refusal content_filter sensitive' }, 'INVALID_REQUEST'],
    [403, { type: 'refusal' }, 'MODEL_REFUSED'], [429, { code: 'CONTENT_FILTER' }, 'MODEL_REFUSED'],
    [500, { stop_reason: 'refusal' }, 'MODEL_REFUSED'],
  ])('classifies status %s and error %j', (status, error, code) => {
    expect(providerError({ error }, status)).toMatchObject({ code })
  })
  it.each([
    ['UPSTREAM_DNS_ERROR', true, 'TRANSPORT'], ['UPSTREAM_DNS_ERROR', false, 'UPSTREAM_DNS_ERROR'],
    ['UPSTREAM_TLS_ERROR', true, 'UPSTREAM_TLS_ERROR'], ['UPSTREAM_TIMEOUT', true, 'TIMEOUT'],
    ['CLIENT_ABORTED', true, 'CLIENT_ABORTED'], ['UPSTREAM_HTTP_ERROR', true, 'SERVER'],
    ['UPSTREAM_HTTP_ERROR', false, 'UPSTREAM_HTTP_ERROR'], ['UPSTREAM_SSE_TRUNCATED', true, 'UPSTREAM_SSE_TRUNCATED'],
    ['USAGE_MISSING', true, 'USAGE_MISSING'], ['UPSTREAM_TIMEOUT', 'true', 'UPSTREAM_TIMEOUT'],
  ])('maps proxy 502 %s with retryable %j to %s', (error, retryable, code) => {
    const failure = providerError({ error, retryable, message: 'private-body' }, 502, new Headers({ 'x-request-id': 'call' }))
    expect(failure.failure).toEqual({ code, status: 502, requestId: 'call', message: `DeepSeek Messages proxy failed (${error})` })
    expect(failure.cause).toBeUndefined()
  })
  it('ignores unknown proxy codes and recognizes the envelope only on 502', () => {
    expect(providerError({ error: 'private-unrecognized-code', retryable: true }, 502).failure)
      .toEqual({ code: 'SERVER', status: 502, message: 'DeepSeek Messages request failed (502)' })
    expect(providerError({ error: 'UPSTREAM_TIMEOUT', retryable: true }, 400).code).toBe('INVALID_REQUEST')
  })
  it('retains request identity and valid Retry-After without inventing missing counters', () => {
    expect(providerError(null, 429, new Headers({ 'retry-after': '2', 'request-id': 'r1' })).failure).toMatchObject({ requestId: 'r1', providerRetryAfterMs: 2000 })
    expect(providerError({}, 503, new Headers({ 'retry-after': new Date(Date.now() + 60_000).toUTCString(), 'x-request-id': 'r2' })).failure.providerRetryAfterMs).toBeGreaterThan(0)
    expect(providerError({}, 500, new Headers({ 'retry-after': 'invalid', 'x-deepseek-request-id': 'r3' })).failure).toMatchObject({ requestId: 'r3' })
  })
})
