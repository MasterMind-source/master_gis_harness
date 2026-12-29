---
description: "ctx.web 的匿名 HTTP(S) 抓取后端：部署方如何挂载有界的 URL 抓取，含同源重定向与仅文本解码。"
kind: "package-reference"
---

# @deepseek-ai/dsh-web-fetch-http

[English](README.md) | 中文

## 概述

通过 `ctx.web` 匿名抓取 HTTP(S) 页面，获取状态码和受限的解码文本。标准 Web 使用 `publicOnly: false`，允许访问私有地址。启用 `publicOnly: true` 后只允许访问公网 HTTPS，并拒绝超限响应。`dsh-tool-web` 中面向模型的 `web_fetch` 工具负责呈现提供方返回的文本。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在已加载 web 服务的组合中挂载本提供方；它以 `http` 抓取提供方身份注册，因此当它是唯一可用的抓取后端时，`ctx.web.fetch()` 会自动解析到它——也可以用 `fetchProvider: http` 固定。

### 何时选择

当部署必须以有界输出抓取页面时选择此后端：不发送凭据，重定向无法逃出源站，每个响应都有上限。

### 最小配置

加载 web 服务与本提供方；可配置上限都有安全默认值，并在插件构造时验证，因此无效值会直接报错，而不是构造出上限荒谬的提供方。URL 安全上限固定为 2,048 个字符。

```yaml
- name: '@deepseek-ai/dsh-web'
- name: '@deepseek-ai/dsh-web-fetch-http'
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `publicOnly` | `false` | 仅直连公网 HTTPS，要求完整的 2xx 响应并严格限制大小 |
| `maxResponseBytes` | `5,000,000` | 响应主体最大字节数 |
| `maxBodyChars` | `100,000` | 解码主体最大字符数 |
| `timeoutMs` | `30,000` | 抓取超时——资源兜底，不是面向模型的工具预算 |
| `maxRedirects` | `5` | 同源重定向最大跳数（`0` 表示不跟随） |
| `userAgent` | `deepseek-harness/…` | 每次请求发送的 `User-Agent` 标头 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-web-fetch-http)是每个受支持字段及其 JSDoc 的穷尽式真源。

### 抓取返回什么

成功调用返回 `WebFetchResult`，包含允许的重定向后的最终 URL、HTTP 状态、解码后的 `html` 或 `text` 正文，以及 `truncated` 标志。默认模式可返回非 2xx 或截断的结果。仅公网模式要求完整的 2xx 响应，并返回 `truncated: false`。

```text
const page = await ctx.web.fetch({ url: 'https://example.com' })
// page.body.kind === 'html' | 'text'; page.statusCode === 200 | 404 | ...
```

### 传输行为

两种模式都要求 URL 不含内嵌凭据且不超过 2,048 个字符，只跟随同源重定向，并限制字节数、字符数、跳数和耗时。两种模式都拒绝不支持的内容类型，并发送产品 `User-Agent`。`publicOnly: false` 时，进程级调度器处理 HTTP(S) 请求并应用已安装的代理策略，允许访问私有地址。

五个 GIS 预设均设置 `publicOnly: true`。此模式要求 HTTPS，并在每一跳校验所有 IPv4 和 IPv6 解析结果。它拒绝私有、回环、链路本地及云元数据地址，也拒绝 IPv6 中嵌入的受阻 IPv4 地址。任一答案受阻都会拒绝整个集合。连接固定到已验证的 IP，保留原始主机名供 TLS SNI 和证书校验，并绕过进程代理。

当系统解析器对公网主机名只返回代理合成地址时，提供方通过 HTTPS 向 Cloudflare DNS 查询两个地址族。如果没有地址的地址族返回了归属于 CNAME 链末端域名或其上级域名的 SOA 记录，提供方可通过 CNAME 链解析单栈主机。任一地址族的响应无效都会阻止连接。

仅公网模式发送 `Accept-Encoding: identity`，拒绝任何非 identity 的内容编码。响应超过字节上限或解码后字符上限时，以 `WEB_FETCH_TOO_LARGE` 失败。提供方不返回部分内容。

对于以逗号或空白拼接、且含有 UTF-8 标签的畸形 charset 声明（例如 `charset=utf-8,gbk`），提供方严格按 UTF-8 解码。恢复路径拒绝非法 UTF-8，不会尝试其他编码。字节上限在字符内部截断时，恢复路径省略不完整的末尾序列并返回 `truncated: true`；使用恢复路径的完整响应必须通过 EOF 检查。合法的单标签声明仍在遇到非法字节时使用替换字符。

### 失败与恢复

失败会抛出 `WebError`，其中包含可供程序路由的错误码：`WEB_INVALID_URL`、`WEB_BLOCKED_URL`、`WEB_FETCH_TOO_LARGE`、`WEB_FETCH_TIMEOUT`、`WEB_REDIRECT_BLOCKED`、`WEB_UNSUPPORTED_CONTENT_TYPE`、`WEB_ABORTED` 或 `WEB_PROVIDER_ERROR`。`WEB_UNSUPPORTED_CONTENT_TYPE` 涵盖不支持的媒体类型、不支持的 charset 声明，以及畸形声明恢复过程中遇到的非法 UTF-8。直接调用方可以按错误码路由；面向模型的 `web_fetch` 工具会在自己的错误包装层内把失败文本呈现给模型。

提供方将系统 DNS 返回的 `198.18.0.0/15`、对应的 IPv4 映射 IPv6 地址段 `::ffff:198.18.0.0/111` 和 `2001:2::/48` 内的地址视为合成地址。即使 Cloudflare 返回这些地址，提供方也不会连接它们。若系统解析结果同时包含合成地址和其他地址，或通过 HTTPS 查询 DNS 失败，`WEB_BLOCKED_URL` 会附带 `subcode: FAKE_IP_PROXY_DETECTED`。消息提示疑似代理合成地址，不泄露解析 IP、域名、URL 或 DNS 答案列表。请停止重试，先修正代理的 DNS 配置。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释提供方背后的设计决策；可观察行为已在[使用本包](#use-this-package)中完整说明。

### 设计理念

本包基于一项职责分离和一套分层超时机制：

- **获取与呈现。** 提供方负责 URL 校验、传输、重定向、上限、字符集解码及拒绝二进制内容。`dsh-tool-web` 负责将 HTML 转为 Markdown 并格式化结果。
- **两层超时。** 提供方的 `timeoutMs` 是直接 `ctx.web.fetch()` 调用方的资源兜底；面向模型的工具调用预算属于 `dsh-tool-call-timeout-policy`，由它触发 `exec.signal`。外层截止期限先到时，提供方报告 `WEB_ABORTED`，策略再以 `TOOL_TIMEOUT` 替换；因此 `WEB_FETCH_TIMEOUT` 标识的是提供方预算耗尽的直接服务调用方。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：配置 schema、上限验证、提供方注册 |
| [`src/provider.ts`](src/provider.ts) | `HttpFetchProvider`：传输、重定向跟随、有界读取、charset 解码 |
| [`src/policy.ts`](src/policy.ts) | URL 校验、同源检查、内容类型分类、charset 解析 |
| [`src/public.ts`](src/public.ts) | `fetchPublicBytes` 通过固定 IP 完整下载公网 HTTPS 内容 |

### 读取路径

提供方根据 `Content-Type` 对响应分类，并按声明的字符集解码。仅公网模式使用 `fetchPublicBytes`，需要获取完整原始字节并自行校验媒体类型的调用方也可使用此函数。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当包级约定不够用时阅读以下页面。它们从共享词汇逐步进入服务、面向模型的工具与设计依据。

- [web 子系统](../../../docs/subsystems/web.zh.md)——穷尽式的抓取请求／结果词汇与错误码。
- [web 包映射](../README.zh.md)——六包家族与各角色。
- [dsh-web](../web/README.zh.md)——本提供方注册进入的 web 服务。
- [dsh-tool-web](../tool-web/README.zh.md)——渲染本提供方正文的面向模型 `web_fetch` 工具。
- [生成配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-web-fetch-http)——每个受支持配置字段及其源声明。
- [web 能力 seam 决策](../../../.agents/notes/implemented/architecture/2026-06-24-web-capability-seam.zh.md)——搜索与抓取为何共用一项提供方选择服务。

-----

<a id="model-experience"></a>
## 模型体验

间接地，通过 `dsh-tool-web`：该工具把本提供方经 `maxBodyChars` 限制的解码文本或由 HTML 转换得到的 markdown 置于抓取结果包装层内，而重定向、标头与传输上限保持隐藏。

#### KV Cache 影响

不会直接导致 KV Cache 失效；请求前缀变更由上述消费方负责。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制说明提供方何时不安全或不合适。它们是当前包约束。

- **默认可访问的地址。** `publicOnly: false` 时，可访问回环地址、私有网络和云元数据主机。
- **只解码文本内容**——包括 html/xhtml 与 `text/*` 加 JSON/XML 家族；缺少 `Content-Type` 或任何二进制类型都会抛出 `WEB_UNSUPPORTED_CONTENT_TYPE`，可提取文本的 PDF 解码属于明确的延期工作。
- **charset 只来自 `Content-Type` 标头**（默认 UTF-8）——HTML `<meta charset>` 声明会被忽略；不支持且不含 UTF-8 标签的声明会抛出异常。
- **UTF-8 恢复是一种优先规则，不是编码检测**——同一组字节可能同时是合法的 UTF-8 和其他编码，长响应也不例外。恢复路径在这种情况下选择 UTF-8；不含 UTF-8 标签的畸形声明仍不受支持。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
