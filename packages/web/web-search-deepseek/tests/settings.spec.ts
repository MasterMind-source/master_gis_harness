/** The `web-search-deepseek` settings section layered over the composition entry. */

import { afterEach, assert, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createLaunchEnvironmentSnapshot, DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'
import WebRuntime from '@deepseek-ai/dsh-web'
import * as deepseekPlugin from '@deepseek-ai/dsh-web-search-deepseek'

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

/** The smallest Anthropic-shaped answer the provider accepts — enough to observe the request. */
const ONE_RESULT = {
  content: [
    { type: 'text', text: 'ok' },
    {
      type: 'web_search_tool_result',
      content: [{ type: 'web_search_result', url: 'https://a.test', title: 'A' }],
    },
  ],
}

async function boot() {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, {})
  const live = await liveConfig(ctx, deepseekPlugin, { apiKey: 'ds-key', baseURL: 'https://search.entry.test/v1' })
  return { ctx, live }

}

afterEach(() => {
  vi.restoreAllMocks()
})

const proxyOrigin = 'http://127.0.0.1:12345'
const proxyGrant = {
  GIS_SESSION_TOKEN: 'a'.repeat(43),
  DEEPSEEK_BASE_URL: proxyOrigin,
  GIS_WEB_SEARCH_BASE_URL: proxyOrigin + '/v1',
  GIS_WEB_SEARCH_MODEL: 'priced-search',
  GIS_WEB_SEARCH_MAX_USES: '2',
}

async function proxyContext(processEnv: Record<string, string>, projectEnv?: Record<string, string>): Promise<Context> {
  const ctx = new Context()
  ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([
    { source: 'process', values: processEnv },
    ...(projectEnv ? [{ source: 'project-env' as const, path: '/project/.env', values: projectEnv }] : []),
  ]))
  await ctx.plugin(WebRuntime, { searchProvider: deepseekPlugin.DEEPSEEK_PROVIDER_ID })
  return ctx
}

/**
 * Run one search and answer the endpoint it reached. A fresh `Response` per
 * call because a body can only be read once, and the call history is cleared
 * because repeated `spyOn` returns the same spy.
 * @param ctx - context whose `ctx.web` serves the search.
 * @returns the URL the provider fetched.
 */
async function searchOnce(ctx: Context): Promise<string> {
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
    .mockImplementation(() => Promise.resolve(jsonResponse(ONE_RESULT)))
  fetchSpy.mockClear()
  await ctx.web.search({ query: 'anything' })
  return String((fetchSpy.mock.calls.at(-1)?.[0] as URL | string | undefined) ?? '')
}

describe('web-search-deepseek settings section', () => {
  it('serves a stored endpoint to the next search without re-registering the provider', async () => {
    const bench = await boot()
    expect(await searchOnce(bench.ctx)).toContain('https://search.entry.test/v1')

    await bench.live.update({
      baseURL: 'https://search.stored.test/v1',
    })

    expect(await searchOnce(bench.ctx)).toContain('https://search.stored.test/v1')
    await bench.ctx.fiber.dispose()
  })

  it('keeps the launcher endpoint, priced model, credential and search cap across live settings changes', async () => {
    const ctx = await proxyContext(proxyGrant)
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse(ONE_RESULT))
    try {
      const live = await liveConfig(ctx, deepseekPlugin, { proxyLocked: true })
      expect(await ctx.web.searchReady('deepseek-account')).toBe(true)
      await ctx.web.search({ query: 'first' })
      await live.update({ proxyLocked: false, apiKey: 'untrusted-key', baseURL: 'https://unproxied.test/v1',
        model: 'deepseek-v4-flash', maxUses: 99 })
      await ctx.web.search({ query: 'second' })
      await live.update({ maxUses: 1 })
      await ctx.web.search({ query: 'third' })

      expect(send).toHaveBeenCalledTimes(3)
      const requestIds = new Set<string | null>()
      for (const [url, init] of send.mock.calls) {
        expect(url).toBe(proxyOrigin + '/v1/messages')
        expect(init).toMatchObject({ method: 'POST', redirect: 'error' })
        const headers = new Headers(init?.headers)
        expect(headers.get('authorization')).toBe('Bearer ' + proxyGrant.GIS_SESSION_TOKEN)
        expect(headers.has('x-api-key')).toBe(false)
        expect(headers.has('x-dsh-auth-token')).toBe(false)
        const requestId = headers.get('x-request-id')
        expect(requestId).toMatch(/^[a-f0-9-]{36}$/)
        requestIds.add(requestId)
        assert(typeof init?.body === 'string')
        const body: unknown = JSON.parse(init.body)
        expect(body).toMatchObject({ model: proxyGrant.GIS_WEB_SEARCH_MODEL,
          tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: Number(proxyGrant.GIS_WEB_SEARCH_MAX_USES) }] })
      }
      expect(requestIds.size).toBe(3)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each<{ inherited: Record<string, string>; required: boolean }>([
    { inherited: { GIS_SESSION_TOKEN: proxyGrant.GIS_SESSION_TOKEN }, required: false },
    { inherited: {}, required: true },
  ])('disables search without inherited pricing, even when project .env supplies a grant', async ({ inherited, required }) => {
    const ctx = await proxyContext(inherited, proxyGrant)
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse(ONE_RESULT))
    try {
      await liveConfig(ctx, deepseekPlugin, { proxyLocked: required, apiKey: 'stored-key' })
      expect(await ctx.web.searchReady()).toBe(false)
      await expect(ctx.web.search({ query: 'blocked' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_UNAVAILABLE' })
      expect(send).not.toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('refuses a partial proxy grant with no priced model at plugin load', async () => {
    const ctx = await proxyContext({ ...proxyGrant, GIS_WEB_SEARCH_MODEL: '' })
    try {
      await expect(ctx.plugin(deepseekPlugin, { proxyLocked: true }))
        .rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
