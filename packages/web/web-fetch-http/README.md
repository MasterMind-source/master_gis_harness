---
description: "The anonymous HTTP(S) fetch backend for ctx.web: how deployments mount bounded URL retrieval with same-origin redirects and text-only decoding."
kind: "package-reference"
---

# @deepseek-ai/dsh-web-fetch-http

English | [中文](README.zh.md)

## Summary

Fetch HTTP(S) pages without credentials through `ctx.web` and receive a status code and bounded, decoded text. Stock Web uses `publicOnly: false`, which permits private destinations. Enable `publicOnly: true` to require public HTTPS and reject oversized responses. The model-facing `web_fetch` tool in `dsh-tool-web` renders the provider's text.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount the provider in a composition that already loads the web service; it registers as the `http` fetch provider, so `ctx.web.fetch()` resolves it automatically when it is the only usable fetch backend — or pin it with `fetchProvider: http`.

### When to choose it

Choose this backend when a deployment must fetch pages with bounded output: no credentials are sent, redirects cannot escape the origin, and every response is capped.

### Minimal configuration

Load the web service and the provider; configurable limits have safe defaults and validate at plugin construction, so an invalid value fails loudly instead of building a provider with nonsensical caps. The URL security limit is fixed at 2,048 characters.

```yaml
- name: '@deepseek-ai/dsh-web'
- name: '@deepseek-ai/dsh-web-fetch-http'
```

| Field | Default | Meaning |
|---|---|---|
| `publicOnly` | `false` | Require direct public HTTPS, a complete 2xx response, and strict size limits |
| `maxResponseBytes` | `5,000,000` | Maximum response body size in bytes |
| `maxBodyChars` | `100,000` | Maximum decoded body length in characters |
| `timeoutMs` | `30,000` | Fetch timeout — a resource backstop, not the model-facing tool budget |
| `maxRedirects` | `5` | Maximum same-origin redirect hops (`0` follows none) |
| `userAgent` | `deepseek-harness/…` | `User-Agent` header sent on every request |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-web-fetch-http) is the exhaustive source for every accepted field and its JSDoc.

### What a fetch returns

A successful call yields a `WebFetchResult` with the final URL after allowed redirects, HTTP status, decoded `html` or `text` body, and a `truncated` flag. The default mode can return non-2xx or truncated results. Public-only mode requires a complete 2xx response and returns `truncated: false`.

```text
const page = await ctx.web.fetch({ url: 'https://example.com' })
// page.body.kind === 'html' | 'text'; page.statusCode === 200 | 404 | ...
```

### Transport behavior

Both modes require URLs of at most 2,048 characters without embedded credentials, follow only same-origin redirects, and enforce byte, character, hop, and time caps. Both reject unsupported content types and send a product `User-Agent`. With `publicOnly: false`, the process-wide dispatcher handles HTTP(S), applies the installed proxy policy, and permits private destinations.

All five GIS presets set `publicOnly: true`. This mode requires HTTPS and validates every IPv4 and IPv6 answer at each hop. It blocks private, loopback, link-local and cloud metadata addresses, including blocked IPv4 addresses embedded in IPv6. One blocked answer rejects the whole set. The connection pins a validated IP, keeps the original hostname for TLS SNI and certificate verification, and bypasses process proxies.

When the system resolver returns only proxy synthetic addresses for a public hostname, the provider queries Cloudflare DNS over HTTPS for both address families. A single-stack hostname can resolve through a CNAME chain when the empty family includes an SOA record for the terminal name or one of its ancestor domains. An invalid reply in either family blocks the connection.

Public-only requests send `Accept-Encoding: identity` and reject any non-identity content encoding. Oversized bodies fail with `WEB_FETCH_TOO_LARGE` if either the byte cap or the decoded character cap is exceeded. The provider returns no partial content.

A malformed comma- or whitespace-joined charset declaration containing a UTF-8 label (such as `charset=utf-8,gbk`) is decoded strictly as UTF-8. Recovery rejects invalid UTF-8 without trying another encoding. When the byte cap cuts a character, recovery omits the incomplete suffix and returns `truncated: true`; a complete response using recovery must pass the EOF check. Valid single-label declarations retain ordinary replacement decoding.

### Failures and recovery

Failures throw `WebError` with a machine-routable code: `WEB_INVALID_URL`, `WEB_BLOCKED_URL`, `WEB_FETCH_TOO_LARGE`, `WEB_FETCH_TIMEOUT`, `WEB_REDIRECT_BLOCKED`, `WEB_UNSUPPORTED_CONTENT_TYPE`, `WEB_ABORTED`, or `WEB_PROVIDER_ERROR`. `WEB_UNSUPPORTED_CONTENT_TYPE` covers unsupported media types, unsupported charset declarations, and invalid UTF-8 during malformed-declaration recovery. Direct callers can route on the code; the model-facing `web_fetch` tool surfaces the failure text to the model under its own error wrapper.

The provider treats system DNS addresses in `198.18.0.0/15`, its IPv4-mapped IPv6 range `::ffff:198.18.0.0/111`, and `2001:2::/48` as synthetic. It never connects to these addresses, even if Cloudflare returns them. If the system answer mixes synthetic and other addresses or the DNS over HTTPS lookup fails, `WEB_BLOCKED_URL` includes `subcode: FAKE_IP_PROXY_DETECTED`. The message identifies a suspected proxy synthetic address without exposing the resolved IP, domain, URL or DNS answer list. Stop retrying until the proxy DNS configuration is corrected.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design decisions behind the provider; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design philosophy

The package is built on one separation and one layered timeout:

- **Retrieval and presentation.** The provider owns URL validation, transport, redirects, caps, charset decoding, and binary rejection. `dsh-tool-web` owns HTML-to-Markdown conversion and result formatting.
- **Two timeout layers.** The provider's `timeoutMs` is a resource backstop for direct `ctx.web.fetch()` callers; the model-facing tool-call budget belongs to `dsh-tool-call-timeout-policy`, which arms `exec.signal`. When the outer deadline fires first the provider reports `WEB_ABORTED` and the policy replaces it with `TOOL_TIMEOUT`; `WEB_FETCH_TIMEOUT` therefore identifies a direct service caller whose provider budget elapsed.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: config schema, limit validation, provider registration |
| [`src/provider.ts`](src/provider.ts) | The `HttpFetchProvider`: transport, redirect following, capped reads, charset decoding |
| [`src/policy.ts`](src/policy.ts) | URL validation, same-origin checks, content-type classification, charset parsing |
| [`src/public.ts`](src/public.ts) | `fetchPublicBytes` for complete, IP-pinned public HTTPS downloads |

### Read path

The provider classifies the response by `Content-Type` and decodes it using the declared charset. Public-only mode shares `fetchPublicBytes` with callers that need complete raw bytes and validate the media type themselves.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the shared vocabulary to the service, the model-facing tools, and the design rationale.

- [Web subsystem](../../../docs/subsystems/web.md) — the exhaustive fetch request/result vocabulary and error codes.
- [Web package map](../README.md) — the six-package family and each role.
- [dsh-web](../web/README.md) — the web service this provider registers into.
- [dsh-tool-web](../tool-web/README.md) — the model-facing `web_fetch` tool that renders this provider's bodies.
- [Generated configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-web-fetch-http) — every accepted config field and its source declaration.
- [Web capability seam decision](../../../.agents/notes/implemented/architecture/2026-06-24-web-capability-seam.md) — why search and fetch share one provider-selection service.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through `dsh-tool-web`, which renders this provider's `maxBodyChars`-bounded decoded text or markdown-shaped HTML under its fetch-result wrapper while redirects, headers, and transport limits remain hidden.

#### KV Cache effect

No direct invalidation; the named consumer owns any request-prefix changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define when the provider is unsafe or a poor fit. They are current package constraints.

- **Default destination access.** With `publicOnly: false`, the reachable addresses include loopback, private networks, and cloud metadata hosts.
- **Only textual content decodes** — html/xhtml and `text/*` plus JSON/XML families; a missing `Content-Type` or any binary type throws `WEB_UNSUPPORTED_CONTENT_TYPE`, and text-extractable PDF decoding is named deferred work.
- **Charset comes only from the `Content-Type` header** (UTF-8 default) — an HTML `<meta charset>` declaration is ignored, and unsupported declarations without a UTF-8 label throw.
- **UTF-8 recovery is a preference, not encoding detection** — bytes can be valid as both UTF-8 and another encoding, even in a long response. Recovery chooses UTF-8 in that case; malformed declarations without a UTF-8 label remain unsupported.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
