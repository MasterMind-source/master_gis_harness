---
description: "在会话授权范围内发现工作区数据、解析引用并初始化目录。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-data-workspace

[English](README.md) | 中文

## 概述

在会话授权范围内发现工作区数据、解析引用并初始化目录。

## 目录

- [用法](#usage)
- [原生工具](#native-tools)
- [权限与生命周期](#authority-and-lifecycle)
- [验证与限制](#verification-and-limits)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

Canonical II-A `gis-data-workspace`, thin native adapter, package `@deepseek-ai/dsh-gis-data-workspace` version `0.2.2-rc.1`. No GIS engine, database, filesystem provider, global Dataset ID or permission service is introduced.

<a id="native-tools"></a>
## 原生工具

Mount the bundle alongside native tools, sessions, sandboxPolicy and SandboxedFileSystem. The plugin requires a live executing Session in ctx.sessions, an existing absolute Session header.cwd and the sandboxed local provider. It does not borrow a fallback root or accept Session/root input.

- `workspace.discover({path, offset?, limit?, version?})` 分页读取直接子项。用 `.` 表示根目录。续页须保持路径和页大小，并传入紧邻上一页返回的 `nextOffset` 和 `version`。`maxEntries` 默认 50，可设为 1–200。科学格式和 GIS 扩展名只提示候选数据。
- workspace.reference({path, layer?, metadata?}): transient DatasetRef projection with canonical native Session URI, relative path, opaque freshness version and optional bytes. Layer (1–256 printable characters) and metadata label/note (1–512 each) remain user annotations. No registry is created.
- workspace.resolve({ref}): pass the complete returned ref. Rechecks Session, URI, path, links, containment, existence and version; returns a canonical absolute path for a native consumer. The consumer reauthorizes its actual read; the URI/result is not a grant.
- workspace.initializeDirectory({path}): atomically create path/README.md with GIS organization guidance through native writeText createIfAbsent and current sandboxPolicy. Creates parents, never overwrites an existing README. Does not create bare empty directories.

maxPathLength defaults to 1024 (64–4096). Paths are relative, without empty/dot/parent components, backslashes, percent encoding, colon, tilde or controls; . alone denotes root. Resolve accepts the exact canonical URI from reference. Intermediate and final symlinks are conservatively refused. All pages/calls recheck live Session and native provider.

<a id="authority-and-lifecycle"></a>
## 权限与生命周期

Native workspace-files permits some outside-file reads. This adapter deliberately confines all actions to the executing Session workspace using native resolve/lstat/stat/contains/processPath and sandboxPolicy.resolve({session}). Discovery opens a Node directory stream only for the authorized canonical local directory and checks child metadata through the sandboxed provider. Reads work in read-only mode; writes follow native current policy. Extra writable roots cannot widen this adapter scope. Native file-address helpers own URI encoding/parsing.

Stable sanitized failure prefixes: WORKSPACE_INPUT, WORKSPACE_CURSOR, WORKSPACE_UNAUTHORIZED, WORKSPACE_ROOT, WORKSPACE_KIND, WORKSPACE_MISSING, WORKSPACE_STALE, WORKSPACE_ALREADY_EXISTS, WORKSPACE_CANCELLED, WORKSPACE_BACKEND, WORKSPACE_IO. Native diagnostic paths are not echoed in errors. After cancelled/failed initialization inspect the target before retrying; newly created parent directories may remain even if atomic file publication fails.

Calls combine caller, disposal and deployment timeout signals (timeoutMs defaults to 15000; 1–60000 milliseconds); disposal removes registrations, aborts and joins owned calls. Native cooperative IO is not a hard deadline. Successful JSON includes native call/Session/task/run receipts and timestamps. Opaque version is not parsed or called a hash; replacement is stale, deletion missing, revoked/cross-Session references unauthorized. Layer and metadata roundtrip without professional validation or persistence.

<a id="verification-and-limits"></a>
## 验证与限制

Run the task-supplied absolute Python interpreter with test-isolated.py --host HOST --output OUTPUT. The stdlib runner copies only this package to task output, links read-only installed peers, runs strict TypeScript and normal installed tsdown, A native POC, B functional/safety tests, npm pack and C actual Tools.execute from the unpacked artifact with real native Session, sandbox policy and FS. It removes temporary instances and retains logs, package/source hashes and receipts. No shared install/build occurs.

Public GDAL v3.11.5 GeoJSON/TIFF and license are copied byte-for-byte from traceable local public fixtures. tests/data/sources.json records upstream URL, retrieval date, SHA256 and size. This run verifies bytes through native FS; no earlier Plugin PASS is inherited. Professional parsing/scientific QC is not applicable.

Linux is the tested scope. Windows, interactive GUI, profile package-manager installation, HMR, shipped-profile recorded model sessions and repository-wide gates remain unverified. These native Tools and README initialization implement the explicit current scope; historical UI-only/DataLibrary APIs are not assumed. Main owns shared integration.

扫描页按本机目录顺序返回条目。持续读取到 `nextOffset` 为 null，并且只在末页 `truncated` 为 false 时将清单视为完整。超过条目、文件总字节或时长预算，或因名称及权限跳过成员时，末页会标明截断及原因。默认累计扫描 10000 项，字节预算默认为最大安全整数。游标签名绑定会话、路径、页大小和扫描进度。目录及已扫前缀的文件状态发生变化时，需从第一页重新扫描。

主机调用方可创建 `WorkspaceDirectoryReader`，用授权回调执行目录扫描。递归模式还限制深度。用同一 reader、扫描参数和返回的 `nextCursor` 续页。条目的 `version` 来自文件状态，可辅助复查。自动配对须等到完整末页。

<a id="dev-note"></a>
## 开发备注

无。

## 工作流执行

package.json 中的工作流声明要求工作区授权，并将目录初始化标记为写入操作。文件引用的版本是用于判断新鲜度的不透明标记。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `workspace.discover`、`workspace.initializeDirectory`、`workspace.reference`、`workspace.resolve` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 可见范围受会话权限和配置根目录限制。
