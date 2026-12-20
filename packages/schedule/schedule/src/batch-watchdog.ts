/** Isolated structured watchdog. Only the trusted proxy can admit a paid request. */
import { watchdogCode, watchdogCodes, watchdogMetrics, watchdogPolicies } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { request } from 'node:http'
import { z } from 'zod'
import { adviceFor, trainingPayload, type Advisor } from './training-monitor.ts'

const metric = z.int().nonnegative()
const payload = z.strictObject({
  errorCode: watchdogCodes, sampleId: z.string().regex(/^sample_[0-9]{3,12}$/), stepId: z.string().regex(/^step_[0-9]{2,12}$/),
  ...watchdogMetrics.shape,
  elapsedMs: metric, attemptCount: metric, itemWakeupsUsed: metric.max(1), batchWakeupsUsed: metric.max(5),
  batchWakeupsRemaining: metric.max(5),
})
const actions = z.enum(['QUARANTINE_AND_CONTINUE', 'RETRY_ONCE', 'SKIP_SAMPLE', 'PAUSE_FOR_MANUAL_REVIEW', 'ABORT_BATCH'])
const decision = z.strictObject({ action: actions })

/** Fixed request vocabulary for one isolated model invocation. */
export type WatchdogInput = z.infer<typeof payload>
/** Proxy transport metadata is separate from model input. */
export type Watchdog = (
  input: WatchdogInput, ids: { batchId: string; taskId: string; requestId: string }, signal: AbortSignal,
) => Promise<unknown>

/**
 * Normalize only known machine identities. Unknown failures require operator review.
 * @param code - Tool failure identity.
 * @returns A permitted watchdog code or undefined.
 */
export function errorCode(code: unknown): WatchdogInput['errorCode'] | undefined {
  return watchdogCode(code)
}

/**
 * Validate model input and enforce action policy even on malformed returns or timeouts.
 * @param input - Host counters and trusted failure identity, already charged a wakeup.
 * @param ids - Ledger correlation only.
 * @param adapter - Single-attempt UDS adapter.
 * @param signal - Host-owned deadline.
 * @returns Effective action or the proxy's hard stop.
 */
export async function decide(
  input: WatchdogInput, ids: Parameters<Watchdog>[1], adapter: Watchdog, signal: AbortSignal,
): Promise<z.infer<typeof actions> | 'BUDGET_EXCEEDED'> {
  const safe = payload.parse(input)
  const pause = 'PAUSE_FOR_MANUAL_REVIEW'
  const policy = watchdogPolicies[safe.errorCode]
  if (policy === 'pause') return pause
  let action: z.infer<typeof actions> = pause
  let expired: (() => void) | undefined
  try {
    signal.throwIfAborted()
    const timeout = new Promise<never>((_, reject) => {
      expired = () => { reject(signal.reason instanceof Error ? signal.reason : new Error('Watchdog aborted')) }
      signal.addEventListener('abort', expired, { once: true })
    })
    const answer = await Promise.race([adapter(safe, ids, signal), timeout])
    action = decision.parse(answer).action
  } catch (error) {
    if (error instanceof BudgetExceeded && policy !== 'quarantine') return 'BUDGET_EXCEEDED'
    // Failed transport and malformed choices consume the reserved wakeup.
  } finally {
    if (expired) signal.removeEventListener('abort', expired)
  }
  if (policy === 'quarantine') return 'QUARANTINE_AND_CONTINUE'
  if (action === 'RETRY_ONCE' && (safe.attemptCount !== 1 || policy !== 'retry-read')) return pause
  return action
}

class BudgetExceeded extends Error {}

/**
 * Use a trusted local Messages socket without provider fallback or retries.
 * @param socketPath - Operator-controlled proxy socket.
 * @param token - Ephemeral proxy authorization.
 * @returns A single-request adapter with a bounded JSON response.
 */
export function proxyWatchdog(socketPath: string, token: string): Watchdog {
  return (input, ids, signal) => send(socketPath, token, ids, signal, 'decide', decision, {
    model: 'deepseek-flash', max_tokens: 2048,
    messages: [{ role: 'user', content: JSON.stringify(payload.parse(input)) }],
    tools: [{ name: 'decide', description: 'Select one action.', input_schema: {
      type: 'object', additionalProperties: false, required: ['action'],
      properties: { action: { type: 'string', enum: actions.options } },
    } }],
    tool_choice: { type: 'tool', name: 'decide' },
  })
}

/** Single-attempt diagnostic channel. No batch action is available to the training advisor.
 * @param socketPath - Trusted proxy.
 * @param token - Local proxy credential.
 * @returns A structured response transport.
 */
export function proxyAdvice(socketPath: string, token: string): Advisor {
  return (input, ids, signal) => {
    const payload = trainingPayload.parse(input)
    const advice = adviceFor('task' in payload ? payload.task : undefined)
    return send(socketPath, token, ids, signal, 'advice_only', advice, {
      model: 'deepseek-flash', max_tokens: 2048,
      messages: [{ role: 'user', content: JSON.stringify(payload) }],
      tools: [{ name: 'advice_only', description: 'Diagnose training and suggest one adjustment. Read only.',
        input_schema: z.toJSONSchema(advice, { target: 'draft-7' }) }],
      tool_choice: { type: 'tool', name: 'advice_only' },
    })
  }
}

function send(socketPath: string, token: string, ids: Parameters<Watchdog>[1], signal: AbortSignal,
  name: string, output: z.ZodObject, message: object): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(message)
    const req = request({ socketPath, path: '/anthropic/v1/messages', method: 'POST', signal, agent: false,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
        'x-deepseek-harness-batch-id': ids.batchId, 'x-deepseek-harness-task-id': ids.taskId,
        'x-deepseek-harness-request-id': ids.requestId },
    }, (res) => {
      let raw = ''
      res.setEncoding('utf8')
      res.on('error', reject)
      res.on('data', (chunk: string) => {
        raw += chunk
        if (raw.length > 65536) res.destroy(new Error('Oversized watchdog response'))
      })
      res.on('end', () => {
        try {
          if (res.statusCode === 402) throw new BudgetExceeded()
          if (res.statusCode !== 200) throw new Error('Proxy refused watchdog')
          const answer = z.object({
            stop_reason: z.enum(['end_turn', 'tool_use']).optional(),
            content: z.array(z.discriminatedUnion('type', [
              z.object({ type: z.literal('thinking') }),
              z.object({ type: z.literal('text'), text: z.string() }),
              z.object({ type: z.literal('tool_use'), name: z.literal(name), input: output }),
            ])),
          }).parse(JSON.parse(raw))
          const final = answer.content.pop()
          if (!final || final.type === 'thinking' || answer.content.some(b => b.type !== 'thinking')) {
            throw new Error('Expected one final watchdog action')
          }
          resolve(final.type === 'text' ? output.parse(JSON.parse(final.text)) : final.input)
        } catch (error) { reject(error instanceof Error ? error : new Error('Invalid watchdog response')) }
      })
    })
    req.on('error', reject)
    req.end(body)
  })
}
