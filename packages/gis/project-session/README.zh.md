---
description: "在原生工作区和会话记录之上管理已授权的轻量 GIS 项目。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-project-session

[English](README.md) | 中文

## 概述

在工作区中归集已授权的 Session 及其记录的 GIS 数据集和成果。用工作区 ID 作为项目 ID，后续可查询这些引用。QGS 和 QGZ 文件可作为现有成果引用。

## 目录

- [用法](#usage)
- [部署](#deployment)
- [工具](#tools)
- [持久化与生命周期](#durability-and-lifecycle)
- [验证](#verification)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

使用项目工具将现有 Session 及其记录的 GIS 结果关联到已授权的工作区。

<a id="deployment"></a>
## 部署

The disabled bundle entry requires `tools`, `sessions`, `sessionPersistence`, `workspaceRegistry`, `storageDomain`, `workspaceFiles`, `sandboxPolicy` and the native local filesystem provider. Use a single Host owner for the metadata domain. Native Workspace membership is not authorization. DSH has no native user ACL here: trusted deployment configuration must explicitly grant each initiating native Session allowed target Session IDs, Workspace IDs and root keys. No grant means denial. Model arguments cannot supply credentials or root paths. `project.create` returns the actual Workspace ID; deployment must grant that ID before subsequent access. Configuration reload is the revocation mechanism.

Required configuration example (replace IDs with actual native IDs):

```yaml
roots: { data: /absolute/trusted/project }
grants:
  - initiator: native-initiating-session
    sessions: [native-initiating-session, native-second-session]
    workspaces: [native-workspace-id]
    roots: [data]
maxResultBytes: 32768
maxSessionBytes: 4194304
maxEvents: 10000
maxFileBytes: 1048576
maxAssociations: 64
maxProjects: 64
pageSize: 8
```

Roots must be existing canonical local directories. Remote filesystem providers fail activation. File access also passes through native workspace-files; the adapter adds containment and symlink checks because native file previews alone permit reads outside a Workspace. Trusted roots and their directory entries must be protected from hostile concurrent rename/symlink mutation by the deployment; Node path checks cannot provide descriptor-relative race isolation. Do not enable this adapter for attacker-controlled shared directories.

<a id="tools"></a>
## 工具

- `project.create(root,title)`: create/retrieve native Workspace at a configured root.
- `project.query(project,offset?)`: read metadata, authorized Session associations and one bounded page of refreshed outcomes. Repeat with `nextOffset`; grants and sources are rechecked on every page. This is also restart recovery: it only reads persisted records and files.
- `project.update(project,description,revision)`: optimistic description update; query supplies the expected revision. Native Workspace title is set at creation, with later title management remaining with the native Workspace owner.
- `project.session(project,session,action)`: native attach/detach of an existing Session with matching cwd. Detach refuses while plugin associations reference the Session.
- `project.associate(project,session,call,kind,pointer)`: retain a dataset/artifact reference at a JSON pointer in the original successful Tool result, or `kind=result,pointer=""` for the whole result. Example file pointers: `/input`, `/output`, `/datasets/0`. File objects require `path`, may contain `sha256` and opaque `version`. Caller hashes are never accepted. Original call/result pairs must each exist exactly once. Ref identities preserve original Session/call/kind/pointer/path/hash/version.

Available means a recorded successful result exists and, for a hashed file, the current bounded bytes match. Missing means a contained file is absent. Stale means recorded reference, opaque version or content hash differs. Unverified means no recorded content hash, even if an opaque version matches. Unknown means file verification exceeds the budget. Unauthorized associations redact source identifiers and paths. Corrupt stores, missing Sessions, invalid links and unavailable services fail the operation; they do not masquerade as an empty project. None of these states certifies scientific validity.

<a id="durability-and-lifecycle"></a>
## 持久化与生命周期

Only bounded descriptions and compound reference keys persist in native storage-domain `gis_project_session` version 1. Native Workspace owns titles and Session membership. Association never modifies membership, and membership mutation never writes plugin metadata, avoiding cross-store half-links. Metadata uses one serialized operation chain and an atomic domain write; description revisions reject conflicting updates. Failures with uncertain durability are quarantined by native domain storage. Cancellation is checked before irreversible writes; cancellation during a native commit may leave the commit durable, so query before retrying. Unload rejects new work, drains admitted operations and closes the domain; Tool registrations unwind with their Cordis scope. Underlying Session events are never appended, copied or replayed by the adapter.

<a id="verification"></a>
## 验证

运行 `python3 packages/gis/project-session/scripts/verify.py --host <built-host> --output <output-directory>`，使用已构建的宿主依赖检查此包。

<a id="dev-note"></a>
## 开发备注

本会话与跨会话关联均要求唯一且通过认证的生产者收据，整条结果的关联也适用。跨会话输出授权还会复核工作区成员、修订号和文件字节。

## 工作流执行

package.json 中的工作流声明要求 Session 工具授权，并将项目查询标记为只读。创建项目、更新项目和变更关联均属于写入。

<a id="model-experience"></a>
## 模型体验

### Explicit project Tools

#### 模型可见内容

Five bounded Tools contribute schemas only; no system prompt section, model calls, background jobs or persistent context injection. Each output is one JSON text block backed by a native structured value. Complete JSON including wrappers must fit `maxResultBytes`; source windows, metadata, associations and file reads have independent caps. Failed validation returns a native Tool error with a stable `GIS_PROJECT_` code and no raw paths. Session scans are bounded but repeated for correctness; no cached permission decision survives a call.

#### 令牌影响

The complete native success envelope, including both structured value and rendered JSON text, is capped by the configured byte limit. Tool schema tokens are added only when the native Agent admits the Tools.

#### KV 缓存影响

Tool schemas remain stable until registration changes. Results append to the caller-owned Session history through the native loop; this package does not replace prompt prefixes or independently request a model.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 使用可信的本地文件系统，由单个 Host 写入元数据，并显式配置 Session 授权。Windows 和完整生产 profile 尚未验证。工具负责管理已记录的引用，范围不包括 UI、QGIS 解析、算法执行、作业控制或科学验证。
- 会话历史支持普通 JSONL 和默认的 Zstandard 压缩 JSONL。Host 在读取压缩历史前检查存储和解码后的字节限额，再核对事件数量及记录的 Session 修订号。工作区文件哈希使用有界读取。查询期间文件被移除时，可能需要显式重试。
- 关联结果需要唯一的成功调用及其 JSON 结果。非 JSON 内容和含多个文本块的结果需要显式适配器。通过原生功能将 Session 移出工作区时，其关联状态为 `detached`。重新加入工作区后，在通过授权和来源检查的前提下可恢复访问。
