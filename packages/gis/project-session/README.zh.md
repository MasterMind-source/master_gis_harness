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

默认停用的整合包条目依赖 `tools`、`sessions`、`sessionPersistence`、`workspaceRegistry`、`storageDomain`、`workspaceFiles`、`sandboxPolicy` 和原生本地文件系统提供方。元数据域由一个 Host 管理。原生 Workspace 成员关系本身无法授予权限。此处没有原生用户 ACL，可信的部署配置必须为每个发起操作的原生 Session 显式授予可访问的目标 Session ID、Workspace ID 和根目录键。缺少授权时拒绝访问。模型参数不能提供凭据或根路径。`project.create` 返回实际的 Workspace ID，部署方须为该 ID 授权后才能继续访问。重新加载配置可撤销授权。

以下为必需的配置示例，请将示例 ID 替换为实际的原生 ID。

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

根目录必须是已存在的规范本地目录。远程文件系统提供方会使插件无法启用。文件访问经过原生 `workspace-files`。原生预览可读取部分 Workspace 之外的文件，因此插件另外检查路径归属和符号链接。部署方必须保护可信根目录及其条目，防止恶意进程并发重命名或更改符号链接。Node 的路径检查无法提供基于目录描述符的竞态隔离。仅在可信方可修改的目录启用此插件。

<a id="tools"></a>
## 工具

- `project.create(root,title)` 在配置的根目录创建或获取原生 Workspace。
- `project.query(project,offset?)` 读取元数据、已授权的 Session 关联和一页有数量上限的最新结果。用 `nextOffset` 读取续页，每页均重新检查授权和数据源。重启后也可用此方法恢复查询，因为它只读取持久化记录和文件。
- `project.update(project,description,revision)` 使用查询返回的预期修订号更新描述，修订号冲突时拒绝更新。原生 Workspace 的标题在创建时设置，后续由原生 Workspace 管理方维护。
- `project.session(project,session,action)` 通过原生操作添加或移除工作目录匹配的现有 Session。插件仍有关联引用该 Session 时，拒绝移除。
- `project.associate(project,session,call,kind,pointer)` 保存原始成功工具结果中指定 JSON 指针的数据集或成果引用。用 `kind=result,pointer=""` 引用完整结果。文件指针示例为 `/input`、`/output` 和 `/datasets/0`。文件对象须含 `path`，可含 `sha256` 和不透明的 `version`。工具不接受调用方提供的摘要。原始调用及结果必须各有且仅有一条。引用身份保留原始 Session、调用、类型、指针、路径、摘要和版本。

`available` 表示已有成功结果记录，且记录了摘要的文件经有界读取核验后内容一致。`missing` 表示授权范围内的文件不存在。`stale` 表示记录的引用、不透明版本或内容摘要不一致。`unverified` 表示缺少已记录的内容摘要，即使不透明版本匹配也如此。`unknown` 表示验证文件需超出预算。未获授权的关联会隐去来源标识和路径。存储损坏、Session 缺失、关联无效或服务不可用会使操作失败。这些状态仅描述引用的可用性，科学有效性须另行验证。

<a id="durability-and-lifecycle"></a>
## 持久化与生命周期

原生存储域 `gis_project_session` 版本 1 只持久化有长度限制的描述和复合引用键。原生 Workspace 管理标题及 Session 成员关系。关联操作只写入插件元数据，成员变更只写入原生 Workspace，避免跨存储留下只完成一半的关联。元数据操作串行执行，使用原子存储域写入。描述修订号用于拒绝冲突更新。原生存储域会隔离持久化结果不确定的失败。不可逆写入前会检查取消信号。若在原生提交期间取消，提交仍可能已持久化，重试前请先查询。卸载会拒绝新请求，等待已受理的操作结束，再关闭存储域。工具注册随所属 Cordis 作用域撤销。插件不会追加、复制或重放底层 Session 事件。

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

### 显式项目工具

#### 模型可见内容

五个有资源上限的工具只提供工具定义，无系统提示段、模型调用、后台任务或持久上下文注入。每个结果都包含一段由原生结构化值生成的 JSON 文本。含外层字段的完整 JSON 必须符合 `maxResultBytes`。来源读取范围、元数据、关联数量和文件读取各有独立上限。校验失败时返回原生工具错误，包含稳定的 `GIS_PROJECT_` 系列代码并隐藏原始路径。每次调用按限额重新扫描 Session 并核验权限。

#### 令牌影响

配置的字节上限适用于完整的原生成功结果，包括结构化值和渲染后的 JSON 文本。只有原生 Agent 准许使用这些工具时，工具定义才会占用令牌。

#### KV 缓存影响

工具定义在注册项变化前保持稳定。原生执行循环将结果追加到调用方的 Session 历史，保留现有提示词前缀。该包无需独立发起模型请求。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 使用可信的本地文件系统，由单个 Host 写入元数据，并显式配置 Session 授权。Windows 和完整生产 profile 尚未验证。工具负责管理已记录的引用，范围不包括 UI、QGIS 解析、算法执行、作业控制或科学验证。
- 会话历史支持普通 JSONL 和默认的 Zstandard 压缩 JSONL。Host 在读取压缩历史前检查存储和解码后的字节限额，再核对事件数量及记录的 Session 修订号。工作区文件哈希使用有界读取。查询期间文件被移除时，可能需要显式重试。
- 关联结果需要唯一的成功调用及其 JSON 结果。非 JSON 内容和含多个文本块的结果需要显式适配器。通过原生功能将 Session 移出工作区时，其关联状态为 `detached`。重新加入工作区后，在通过授权和来源检查的前提下可恢复访问。
