---
description: "基于当前 Session 授权文件引用的只读 GIS 上下文筛选。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-agent-context

[English](README.md) | 中文

## 概述

基于当前 Session 授权文件引用的只读 GIS 上下文筛选。

## 目录

- [用法](#usage)
- [筛选上下文](#select-context)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

受信任的 Host 调用方需要为当前 Session 筛选 GIS 元数据时，可启用可选的 `gis-agent-context` bundle 条目。服务使用原生 Session 和文件系统 provider。默认每次调用最多检查 32 个引用，返回 32,768 个 UTF-8 字节，时限 5 秒。通过条目的 `maxReferences`、`maxBytes` 和 `timeoutMs` 修改上限。

`gisAgentContext.limits` 提供当前部署的引用数和快照字节上限。`GIS_CONTEXT_LIMITS` 提供服务允许的最大值，即 128 个引用和 1 MiB。

<a id="select-context"></a>
## 筛选上下文

调用 `ctx.gisAgentContext.select(session, request, authorize, signal)`，传入已挂载的 Session、与它明确关联的相对文件引用、任务标签和字段，以及条目数和 JSON 字节预算。受信任的事实提供方提交文件版本与可归因的观测，并在 `authorize` 中检查 Session、候选引用和观测的当前授权。服务在查询文件前和返回观测前分别检查授权。授权方需响应取消信号，并在每次检查时读取当前授权。

原生文件系统将引用限制在 Session 工作区内，并把当前文件版本与提交的版本比对。快照区分已检查事实、用户陈述、未知值、相互冲突的检查结果和过期文件。拒绝授权的引用只计数。服务查询文件的文件系统元数据，按原值投影提供方提交的观测。优先级从高到低为显式选中、直接依赖、项目成果和相关元数据。同级按任务标签匹配数及稳定引用 ID 排序。

已检查的观测可包含几何类型、坐标参考系、波段和范围。

必需字段的缺口统计覆盖所有已授权引用，包括因预算省略的条目。返回条目保留来源和提供方提交的限制。完整 JSON 超出字节预算时舍弃排序靠后的引用。预算无法容纳快照外层和必需字段缺口，或请求边界无效时，服务以 `GIS_CONTEXT_INPUT` 拒绝。Session 或工作区不可用时以 `GIS_CONTEXT_SCOPE` 拒绝。取消、超时和 provider 错误会拒绝整个请求。筛选后若授权或来源有变，丢弃已有结果，在下一次使用前重新调用 `select`。

挂载 `gis-hardware-advisor` 后，快照优先容纳筛选出的引用，并在余下预算允许时加入 `hardwareGuidance`。指导包含各后端的检测结果、沙箱执行验证和隔离级别，以及已审核工作负载的放置建议、CPU 线程预算和内存估算。

宿主通过发布授权后重新核对文件版本。如果文件在选择期间发生变化，快照将该引用标记为过期，并省略旧字段值。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Host 筛选

#### 模型可见内容

服务向受信任的 Host 调用方返回类型化快照。挂载硬件顾问后，当前 Session 的模型也会通过原生运行时上下文收到紧凑的 `hardwareGuidance`。

#### Token 影响

可选的硬件指导增加固定数量的后端状态和一项放置建议。Host 快照预算按 UTF-8 JSON 字节计量。

#### KV 缓存影响

硬件指导使用运行时上下文快照，指导变化时会更新快照。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 服务处理显式提交的引用和观测，每次调用检查原生文件版本，快照由调用方保存在内存中。项目元数据自动检索、托管快照持久化与重放和 tokenizer 预算留待后续。专业元数据提取和科学验证由观测提供方负责。
