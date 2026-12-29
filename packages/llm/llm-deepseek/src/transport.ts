/** Normalize HTTP and in-band Messages errors into provider-neutral failures. */

import { isContextWindowExceededError, isQuotaExceededError, LlmError, ProviderRequestId } from '@deepseek-ai/dsh-llm'

/** Fixed diagnostic for structured refusals, independent of provider text. */
export const MODEL_REFUSAL = {
  code: 'MODEL_REFUSED',
  message: 'DeepSeek declined the request. Review the request before trying again.',
} as const

function isRefusal(value: unknown): boolean {
  return typeof value === 'string' && ['refusal', 'content_filter', 'sensitive', 'model_refused'].includes(value.toLowerCase())
}

// Loopback Messages proxy codes and their eligible LLM retry policy codes.
const proxyFailures = {
  UPSTREAM_DNS_ERROR: 'TRANSPORT',
  UPSTREAM_TLS_ERROR: null,
  UPSTREAM_TIMEOUT: 'TIMEOUT',
  CLIENT_ABORTED: null,
  UPSTREAM_HTTP_ERROR: 'SERVER',
  UPSTREAM_SSE_TRUNCATED: null,
  USAGE_MISSING: null,
} as const

/** Read only provider error fields used by bounded Files recovery.
 * @param raw - decoded HTTP error response.
 * @returns code, type, and message text, without unrelated response fields.
 */
export function providerErrorDetail(raw: unknown): string {
  const error = typeof raw === 'object' && raw !== null && 'error' in raw ? raw.error : undefined
  if (typeof error !== 'object' || error === null) return ''
  const fields = error as Record<string, unknown>
  return [fields.code, fields.type, fields.message].filter((value): value is string => typeof value === 'string').join(' ')
}

/** Classify a provider error without trusting arbitrary response fields.
 * @param raw - decoded response or in-band error event.
 * @param status - HTTP status when the error preceded streaming.
 * @param headers - response headers for retry delay and request identity.
 * @returns a stable error consumed by LlmRuntime and llm-retry.
 */
export function providerError(raw: unknown, status: number | undefined, headers?: Headers): LlmError {
  const envelope = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {}
  const id = headers?.get('request-id') ?? headers?.get('x-request-id') ?? headers?.get('x-deepseek-request-id')
  const identity = id ? { requestId: ProviderRequestId(id) } : {}
  const error = typeof envelope.error === 'object' && envelope.error !== null ? envelope.error as Record<string, unknown> : {}
  if ([error.code, error.type, error.stop_reason, envelope.code, envelope.type, envelope.stop_reason, envelope.error].some(isRefusal)) {
    return new LlmError(MODEL_REFUSAL.message, MODEL_REFUSAL.code, { ...identity, ...status === undefined ? {} : { status } })
  }
  if (status === 502 && typeof envelope.error === 'string' && Object.hasOwn(proxyFailures, envelope.error)) {
    const proxyCode = envelope.error as keyof typeof proxyFailures
    const retryCode = envelope.retryable === true ? proxyFailures[proxyCode] : null
    return new LlmError(`DeepSeek Messages proxy failed (${proxyCode})`, retryCode ?? proxyCode, { status, ...identity })
  }
  const message = typeof error.message === 'string' ? error.message : `DeepSeek Messages request failed (${status ?? 'stream error'})`
  const type = typeof error.type === 'string' ? error.type : ''
  const detail = `${type} ${typeof error.code === 'string' ? error.code : ''} ${message}`
  let code: string
  if (status === 401 || status === 403 || ['authentication_error', 'permission_error'].includes(type)) code = 'AUTH'
  else if (isQuotaExceededError(detail) || status === 402) code = 'QUOTA'
  else if (status === 429 || type === 'rate_limit_error') code = 'RATE_LIMIT'
  else if (isContextWindowExceededError(detail)) code = 'CONTEXT_WINDOW_EXCEEDED'
  else if (status === 400 || status === 413 || type === 'invalid_request_error') code = 'INVALID_REQUEST'
  else if ((status !== undefined && status >= 500) || ['api_error', 'overloaded_error'].includes(type)) code = 'SERVER'
  else code = status === undefined ? 'SERVER' : `HTTP_${status}`
  const retry = headers?.get('retry-after')
  const delay = retry == null ? NaN : /^\d+(?:\.\d+)?$/u.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now()
  return new LlmError(message, code, {
    ...status === undefined ? {} : { status },
    ...identity,
    ...Number.isFinite(delay) && delay > 0 ? { providerRetryAfterMs: delay } : {},
  })
}
