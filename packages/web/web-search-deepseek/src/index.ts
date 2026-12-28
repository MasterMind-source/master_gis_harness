/**
 * Register a DeepSeek-backed provider in `ctx.web`. It calls the Anthropic-compatible Messages API
 * with native `web_search_20250305`. A search initiated by a Session on the DeepSeek account route
 * authenticates with the account token when the account service allows the search endpoint;
 * every other stock search reuses `DEEPSEEK_API_KEY` through a separate auxiliary endpoint.
 * The provider reports itself not ready for a model request whose search would have no credential.
 * Supervised GIS launches use only their launch-time proxy grant and priced search policy.
 * @module @deepseek-ai/dsh-web-search-deepseek
 */
import type { Volatile } from '@deepseek-ai/cordis'

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import type {} from '@deepseek-ai/dsh-session'
import { WebError } from '@deepseek-ai/dsh-web'
import {
  DeepSeekSearchProvider,
  DEEPSEEK_DEFAULT_API_VERSION,
  DEEPSEEK_DEFAULT_BASE_URL,
  DEEPSEEK_DEFAULT_MAX_TOKENS,
  DEEPSEEK_DEFAULT_MAX_USES,
  DEEPSEEK_DEFAULT_MODEL,
  DEEPSEEK_PROVIDER_ID,
} from './provider.ts'
import type { DeepSeekSearchProviderOptions } from './provider.ts'

export {
  DeepSeekSearchProvider,
  DEEPSEEK_DEFAULT_API_VERSION,
  DEEPSEEK_DEFAULT_BASE_URL,
  DEEPSEEK_DEFAULT_MAX_TOKENS,
  DEEPSEEK_DEFAULT_MAX_USES,
  DEEPSEEK_DEFAULT_MODEL,
  DEEPSEEK_PROVIDER_ID,
} from './provider.ts'
export type { DeepSeekSearchLlmRequest, DeepSeekSearchProviderOptions } from './provider.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-search-deepseek'

/** The web seam this provider registers into. */
export const inject = ['web']

const DEFAULT_API_KEY_ENV = 'DEEPSEEK_API_KEY'

/** Plugin config (all optional — `apply` fills env-var and constant defaults). */
export interface Config {
  /** Literal DeepSeek API key; prefer {@link apiKeyEnv} so no secret enters configuration files. */
  apiKey: Volatile<string | undefined>
  /** Credential reference resolved for each search; defaults to `DEEPSEEK_API_KEY`. */
  apiKeyEnv: Volatile<string>
  /** Anthropic-compatible endpoint base; `/messages` is appended. */
  baseURL: Volatile<string | undefined>
  /** Anthropic-format model name. Defaults to `deepseek-v4-flash`. */
  model: Volatile<string>
  /** `anthropic-version` header value. Defaults to `2023-06-01`. */
  apiVersion: Volatile<string>
  /** Upper bound on generated tokens for the Messages request. Defaults to 4096. */
  maxTokens: Volatile<number>
  /** Maximum `web_search` server-tool uses per request. Defaults to 5. */
  maxUses: Volatile<number>
  /** Require a launch-time GIS proxy policy. Defaults to false; supervised GIS launches always require it. */
  proxyLocked: boolean
}

export const Config = z.object({
  apiKey: z.string().role('secret').volatile(),
  apiKeyEnv: z.string().role('credential-ref').default(DEFAULT_API_KEY_ENV).volatile(),
  // Declared here rather than only at the use site: a configuration surface
  // renders the resolved section, so a default the schema does not carry reads
  // there as no value at all.
  baseURL: z.string().volatile(),
  model: z.string().default(DEEPSEEK_DEFAULT_MODEL).volatile(),
  apiVersion: z.string().default(DEEPSEEK_DEFAULT_API_VERSION).volatile(),
  maxTokens: z.number().step(1).min(1).default(DEEPSEEK_DEFAULT_MAX_TOKENS).volatile(),
  maxUses: z.number().step(1).min(1).default(DEEPSEEK_DEFAULT_MAX_USES).volatile(),
  proxyLocked: z.boolean().default(false),
})

/**
 * Auxiliary-search endpoint, independent of the conversation adapter's
 * `$DEEPSEEK_BASE_URL` and selected protocol.
 */
const SEARCH_BASE_URL_ENV = 'DEEPSEEK_SEARCH_BASE_URL'

/** Provider route id `dsh-llm-deepseek-account` registers; `request/context` events record it per Session. */
const ACCOUNT_PROVIDER = 'deepseek-account'

/** Settings namespace carrying this provider's endpoint, model, and key reference. */
export const WEB_SEARCH_DEEPSEEK_SETTINGS_NAMESPACE = 'web-search-deepseek'

/** Options for one search, with the key reference the readiness check reads. */
type SearchOptions = DeepSeekSearchProviderOptions & { readonly apiKeyEnv: CredentialRef }
type SearchSettings = Omit<Config, 'proxyLocked'>
type ProxySearch = { baseURL: string; model: string; maxUses: number; proxySessionToken: string }

/**
 * Read the supervisor's policy from the inherited process layer. Return undefined for stock
 * search and null for a locked launch with search disabled. A partial or invalid grant fails at load.
 * @param ctx - plugin context supplying the launch environment snapshot.
 * @param required - whether the preset requires the proxy even when launched outside the supervisor.
 * @returns the fixed proxy endpoint, tariff model, use cap, and session grant when search is enabled.
 */
function proxySearch(ctx: Context, required: boolean): ProxySearch | null | undefined {
  const environment = launchEnvironmentOf(ctx)
  const inherited = (name: string) => environment.getFrom(name, ['process'])?.value
  const proxySessionToken = inherited('GIS_SESSION_TOKEN')
  const baseURL = inherited('GIS_WEB_SEARCH_BASE_URL')
  const model = inherited('GIS_WEB_SEARCH_MODEL')
  const cap = inherited('GIS_WEB_SEARCH_MAX_USES')
  if (baseURL === undefined && model === undefined && cap === undefined) {
    return required || proxySessionToken !== undefined ? null : undefined
  }
  const maxUses = Number(cap)
  if (!proxySessionToken || !/^[A-Za-z0-9_-]{43}$/u.test(proxySessionToken)
    || !baseURL || !/^http:\/\/127\.0\.0\.1:\d+\/v1$/u.test(baseURL) || !URL.canParse(baseURL)
    || baseURL !== `${inherited('DEEPSEEK_BASE_URL')}/v1`
    || !model || !/^[a-z0-9.-]{1,80}$/u.test(model)
    || !cap || !/^[1-9]\d*$/u.test(cap) || !Number.isSafeInteger(maxUses)) {
    throw new WebError('Invalid launcher web search policy. Check the GIS launcher policy and restart the instance.', 'WEB_PROVIDER_ERROR')
  }
  return { baseURL, model, maxUses, proxySessionToken }
}

/**
 * Project one resolved section into the options the provider serves its next
 * search with. Environment fallbacks stay here rather than in the provider:
 * every value it reads is already fully defaulted.
 * @param ctx - plugin context supplying the credential and environment planes.
 * @param config - the currently authoritative section.
 * @param proxy - the launch-time GIS grant, when the search is metered by the launcher.
 * @returns options for one search.
 */
function resolveOptions(
  ctx: Context, config: { [K in keyof SearchSettings]: ReturnType<SearchSettings[K]['get']> }, proxy?: ProxySearch,
): SearchOptions {
  const common: Pick<SearchOptions, 'apiVersion' | 'maxTokens' | 'recordRequest'> = {
    apiVersion: config.apiVersion,
    maxTokens: config.maxTokens,
    recordRequest: (request) => {
      ctx.get('agents')?.currentInitiator()?.session.append('web/deepseek-search-llm-request', request)
    },
  }
  if (proxy !== undefined) {
    return { ...common, ...proxy, apiKeyEnv: credentialRef('GIS_SESSION_TOKEN') }
  }
  const apiKeyEnv = credentialRef(config.apiKeyEnv)
  const literalApiKey = config.apiKey !== undefined && config.apiKey.length > 0
    ? config.apiKey
    : undefined
  return {
    ...common,
    ...literalApiKey === undefined ? {} : { apiKey: literalApiKey },
    resolveAccountToken: async (endpoint) => {
      // The latest request context names the route that served the model
      // request which called this search, as account sign-out reads it.
      const provider = ctx.get('agents')?.currentInitiator()?.session.requestContext()?.provider
      if (provider !== ACCOUNT_PROVIDER) return undefined
      return await ctx.get('deepseekAccount')?.resolveToken(endpoint)
    },
    resolveApiKey: async () => {
      const credentials = ctx.get('credentials')
      if (credentials !== undefined) return (await credentials.resolve(apiKeyEnv))?.value
      // Without the seam the environment is the whole credential plane.
      const ambient = launchEnvironmentOf(ctx).get(apiKeyEnv)
      return ambient !== undefined && ambient.value.length > 0 ? ambient.value : undefined
    },
    apiKeyEnv,
    baseURL: config.baseURL
      ?? launchEnvironmentOf(ctx).get(SEARCH_BASE_URL_ENV)?.value
      ?? DEEPSEEK_DEFAULT_BASE_URL,
    model: config.model,
    maxUses: config.maxUses,
  }
}

/**
 * Whether the search a model request on `route` would make has a credential, checked in the order
 * the search resolves them: the account token first on the account route, then the API key. A failed
 * read answers false, because the search fails on that read instead of trying the next credential.
 * Only presence is checked: the API key's value is not read and the endpoint is not contacted, so a
 * wrong key or an endpoint without native search still counts as configured.
 * @param ctx - plugin context supplying the account, credential, and environment planes.
 * @param options - options the next search would use.
 * @param route - provider route of the model request being assembled.
 * @returns whether the account token or an API key is available to that search.
 */
async function searchConfigured(
  ctx: Context, options: SearchOptions, route: string | undefined,
): Promise<boolean> {
  if (options.proxySessionToken !== undefined) return true
  const account = ctx.get('deepseekAccount')
  if (route === ACCOUNT_PROVIDER && account !== undefined) {
    let token: string | undefined
    try { token = await account.resolveToken(`${options.baseURL}/messages`) }
    catch (_unreadableGrant) { return false /* The search fails on this read before it tries the API key. */ }
    if (token !== undefined && token.length > 0) return true
  }
  if (options.apiKey !== undefined) return true
  const credentials = ctx.get('credentials')
  if (credentials === undefined) {
    const ambient = launchEnvironmentOf(ctx).get(options.apiKeyEnv)
    return ambient !== undefined && ambient.value.length > 0
  }
  try { return (await credentials.describe(options.apiKeyEnv)).configured }
  catch (_unreadableStore) { return false /* A store that cannot be read supplies no key to the search either. */ }
}

/**
 * Register the DeepSeek search provider with `ctx.web`. Its `ready()` answers whether a
 * search for a model request on the given route would have a credential to send.
 */
export function apply(ctx: Context, config: Config): void {
  const proxy = proxySearch(ctx, config.proxyLocked)
  if (proxy === null) {
    ctx.web.registerSearchProvider({
      id: DEEPSEEK_PROVIDER_ID,
      // Keep the policy denial selectable so searchReady() can report false.
      available: () => true,
      ready: () => Promise.resolve(false),
      search: () => Promise.reject(
        new WebError('Web search is disabled. Configure a priced web search policy in the GIS launcher.', 'WEB_PROVIDER_UNAVAILABLE'),
      ),
    })
    return
  }
  const options = () => resolveOptions(ctx, {
    apiKey: config.apiKey.get(), apiKeyEnv: config.apiKeyEnv.get(), baseURL: config.baseURL.get(), model: config.model.get(),
    apiVersion: config.apiVersion.get(), maxTokens: config.maxTokens.get(), maxUses: config.maxUses.get(),
  }, proxy)
  const provider = new DeepSeekSearchProvider(options)
  ctx.web.registerSearchProvider({
    id: provider.id,
    available: () => provider.available(),
    ready: llmProvider => searchConfigured(ctx, options(), llmProvider),
    search: (request, signal) => provider.search(request, signal),
  })
}
