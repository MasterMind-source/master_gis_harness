/**
 * Bounded HTTP(S) retrieval for `ctx.web`: validates URLs, follows only same-origin redirects,
 * enforces time and size limits, classifies and decodes text, and leaves presentation to
 * `@deepseek-ai/dsh-tool-web`. Requests carry no browser cookies
 * or ambient credentials.
 * @module @deepseek-ai/dsh-web-fetch-http/provider
 */

import { WebError } from '@deepseek-ai/dsh-web'
import type { WebFetchBody, WebFetchProvider, WebFetchRequest, WebFetchResult } from '@deepseek-ai/dsh-web'
import { deadline } from '@deepseek-ai/dsh-timeout'
import type { Response } from 'undici'
import {
  classifyContentType, decoderForCharset, isRedirectStatus, parseCharset, redirectTarget,
  translateAbortOrNetwork, validateFetchUrl,
} from './policy.ts'
import { fetchPublicBytes } from './public.ts'

/** Resolved provider limits (the plugin's schemastery Config supplies defaults). */
export interface HttpFetchLimits {
  /** Opt into pinned public HTTPS. Omission retains the process dispatcher and ordinary HTTP(S) behavior. */
  publicOnly?: boolean
  /** Public mode only. Pin Cloudflare DoH to 1.1.1.1 or 1.0.0.1, overriding DSH_DOH_BOOTSTRAP_IP. */
  dohBootstrapIp?: string
  /** Maximum response body size in bytes (read is aborted past this). */
  maxResponseBytes: number
  /** Maximum decoded body length in characters (public-only rejects overflow, ordinary fetch truncates). */
  maxBodyChars: number
  /** Default fetch timeout in milliseconds. */
  timeoutMs: number
  /** Maximum number of (same-origin) redirect hops to follow. */
  maxRedirects: number
  /** `User-Agent` header sent on every request. */
  userAgent: string
}

/** Stable id this provider registers under. */
export const LOCAL_FETCH_PROVIDER_ID = 'http'

/** The anonymous HTTP(S) fetch provider. */
export class HttpFetchProvider implements WebFetchProvider {
  readonly id = LOCAL_FETCH_PROVIDER_ID

  /** @param limits - resolved transport and response limits. */
  constructor(private readonly limits: HttpFetchLimits) {}

  /** No credentials to check — an anonymous fetcher is always usable. */
  available(): boolean {
    return true
  }

  /**
   * Fetch text within the configured limits. Public mode refuses byte or character overflow
   * with `WEB_FETCH_TOO_LARGE` instead of returning a partial body.
   * @param request - URL to retrieve.
   * @param signal - caller cancellation.
   * @returns the decoded body and its truncation status.
   */
  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    if (signal?.aborted) throw new WebError('web fetch aborted', 'WEB_ABORTED')

    if (this.limits.publicOnly) {
      const result = await fetchPublicBytes({
        url: request.url, signal, timeoutMs: this.limits.timeoutMs, maxBytes: this.limits.maxResponseBytes,
        maxRedirects: this.limits.maxRedirects, userAgent: this.limits.userAgent, dohBootstrapIp: this.limits.dohBootstrapIp,
      })
      return this.decode(result.finalUrl, result.status, textFormat(result.contentType), result.body, false)
    }

    // One signal stops both the request and body read. The deadline's TimeoutReason later
    // distinguishes this provider's timeout from caller or outer-deadline cancellation.
    using d = deadline(signal, this.limits.timeoutMs, 'WEB_FETCH_TIMEOUT')
    return await this.followAndRead(request.url, d.signal)
  }

  /** Follow same-origin redirects up to the hop cap, then read the final response. */
  private async followAndRead(initialUrl: string, signal: AbortSignal): Promise<WebFetchResult> {
    let currentUrl = validateFetchUrl(initialUrl)
    let redirectsFollowed = 0

    for (;;) {
      const response = await this.requestOnce(currentUrl, signal)
      if (isRedirectStatus(response.status)) {
        try {
          currentUrl = redirectTarget(
            currentUrl, response.status, response.headers.get('location'), redirectsFollowed, this.limits.maxRedirects,
          )
        } finally {
          await response.body?.cancel()
        }
        redirectsFollowed++
        continue
      }

      return await this.readBody(response, currentUrl, signal)
    }
  }

  /** Send one GET through the process-wide dispatcher, which applies the installed proxy policy. */
  private async requestOnce(url: URL, signal: AbortSignal): Promise<Response> {
    const headers = {
      'user-agent': this.limits.userAgent,
      'accept': 'text/html,application/xhtml+xml,text/*;q=0.9,application/json;q=0.8',
    }
    try {
      // Keep the Node-only transport out of browser-worker startup; a real request loads it here.
      const { fetch } = await import('undici')
      return await fetch(url, { method: 'GET', redirect: 'manual', headers, signal })
    } catch (error: unknown) {
      throw translateAbortOrNetwork(error, signal)
    }
  }

  /** Read, byte-cap, classify, and decode the final response body. */
  private async readBody(response: Response, finalUrl: URL, signal: AbortSignal): Promise<WebFetchResult> {
    let format: ReturnType<typeof textFormat>
    try {
      format = textFormat(response.headers.get('content-type'))
    } catch (error: unknown) {
      await response.body?.cancel()
      throw error
    }
    const { bytes, truncatedByBytes } = await this.readCapped(response, signal)
    return this.decode(finalUrl.toString(), response.status, format, bytes, truncatedByBytes)
  }

  private decode(
    url: string, statusCode: number, { kind, decoder }: ReturnType<typeof textFormat>, bytes: Uint8Array, truncatedByBytes: boolean,
  ): WebFetchResult {
    let decoded: string
    try {
      // Only a real byte-cap truncation permits an incomplete UTF-8 suffix.
      decoded = decoder.decode(bytes, { stream: decoder.fatal && truncatedByBytes })
    } catch (error: unknown) {
      throw new WebError(
        'response body is not valid UTF-8 for the malformed charset declaration',
        'WEB_UNSUPPORTED_CONTENT_TYPE',
        { cause: error },
      )
    }
    const truncatedByChars = decoded.length > this.limits.maxBodyChars
    if (truncatedByChars && this.limits.publicOnly) {
      throw new WebError(`response exceeds the maximum of ${this.limits.maxBodyChars} characters`, 'WEB_FETCH_TOO_LARGE')
    }
    const content = truncatedByChars ? decoded.slice(0, this.limits.maxBodyChars) : decoded
    const body: WebFetchBody = kind === 'html' ? { kind: 'html', content } : { kind: 'text', content }

    return {
      url,
      statusCode,
      body,
      truncated: truncatedByBytes || truncatedByChars,
    }
  }

  /**
   * Read the response stream up to `maxResponseBytes`. A `Content-Length` over
   * the cap rejects immediately with `WEB_FETCH_TOO_LARGE`; a stream that grows
   * past the cap is cut short (`truncatedByBytes`) rather than rejected, so a
   * server that under-reports still yields a bounded usable body.
   */
  private async readCapped(response: Response, signal: AbortSignal): Promise<{ bytes: Uint8Array; truncatedByBytes: boolean }> {
    const declared = response.headers.get('content-length')
    if (declared !== null) {
      const length = Number(declared)
      if (Number.isFinite(length) && length > this.limits.maxResponseBytes) {
        await response.body?.cancel()
        throw new WebError(`response exceeds the maximum of ${this.limits.maxResponseBytes} bytes`, 'WEB_FETCH_TOO_LARGE')
      }
    }

    /* v8 ignore next -- a 2xx Response from fetch always exposes a body stream; the null guard is defensive. */
    if (response.body === null) return { bytes: new Uint8Array(0), truncatedByBytes: false }

    const chunks: Uint8Array[] = []
    let total = 0
    let truncatedByBytes = false
    // Undici exposes response chunks as `any`; Fetch guarantees body chunks are Uint8Array.
    const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const remaining = this.limits.maxResponseBytes - total
        // Only DROPPED bytes count as truncation: a chunk that exactly fills the
        // remaining capacity keeps all its bytes and we read on to observe EOF,
        // so an exactly-at-cap body is not falsely flagged truncated.
        if (value.byteLength > remaining) {
          chunks.push(value.subarray(0, remaining))
          total += remaining
          truncatedByBytes = true
          break
        }
        chunks.push(value)
        total += value.byteLength
      }
    } catch (error: unknown) {
      /* v8 ignore next -- mid-stream read fault needs a network drop after headers; translate path covered by request-phase tests. */
      throw translateAbortOrNetwork(error, signal)
    } finally {
      /* v8 ignore next 4 -- cancel() after a completed/broken read settles without rejecting; unobserved best-effort cleanup. */
      await reader.cancel().catch(() => {
        // Cancel after a successful read (or after we broke past the cap) is
        // best-effort cleanup; the bytes we need are already collected.
      })
    }

    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { bytes, truncatedByBytes }
  }
}

function textFormat(contentType: string | null) {
  const kind = classifyContentType(contentType)
  if (kind === undefined) {
    throw new WebError(`unsupported content type "${contentType ?? 'unknown'}"`, 'WEB_UNSUPPORTED_CONTENT_TYPE')
  }
  return { kind, decoder: decoderForCharset(parseCharset(contentType)) }
}
