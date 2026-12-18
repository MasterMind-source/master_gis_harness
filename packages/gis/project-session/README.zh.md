---
description: "在原生工作区和会话记录之上管理已授权的轻量 GIS 项目。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-project-session

[English](README.md) | 中文

## 概述

在原生工作区和会话记录之上管理已授权的轻量 GIS 项目。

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

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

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

Run `/usr/bin/python3 packages/gis/project-session/scripts/verify.py --host /absolute/built/native/host --output /task/output/verification` with task-owned `TMPDIR`. It builds TypeScript and runtime artifacts, checks types again, packs the candidate, then runs native tests against the extracted archive using read-only Host peers. No installs or upgrades occur. `tests/test_contract.py` exposes the same check to `/usr/bin/python3 -m pytest` with `GIS_PROJECT_HOST` and `GIS_PROJECT_OUTPUT` set. See [DEVELOPMENT.md](DEVELOPMENT.md) for actual evidence and scope.

<a id="dev-note"></a>
## 开发备注

本会话与跨会话关联均要求唯一且通过认证的生产者收据，整条结果的关联也适用。跨会话输出授权还会复核工作区成员、修订号和文件字节。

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

- 仅适用于可信的单宿主部署，未提供原生用户访问控制。
