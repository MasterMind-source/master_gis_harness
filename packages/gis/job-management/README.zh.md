---
description: "工作台组件 @deepseek-ai/dsh-gis-job-management 的部署与使用说明。"
kind: package-bundle
---

# GIS 作业管理

[English](README.md) | 中文

## 概述

工作台组件 @deepseek-ai/dsh-gis-job-management 的部署与使用说明。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

本包通过 `ctx.gis.job_view` 将原生 `ctx.jobs` 记录投影给宿主 UI；不注册模型工具，也不拥有执行、调度、存储或取消机制。

每次调用都需要 Agent 上下文，并验证传入 Session 是该 Agent 的精确存活 Session；原生 Registry 继续执行作业所有权校验。`list(session, filter, pageSize, cursor)` 支持 `all`、`running`、`terminal`。游标不透明且最多 2048 字符，绑定 Session、过滤器、页大小和当前 Registry 快照；任意 Registry 事件都会使其失效。

`cancel(session, jobId, reason)` 返回原生 `requested` 或 `already-finished`。取消请求后，作业保持 `stopping` 直到执行方报告终态。服务将首次观察到的停止事件时间写入 `cancel.requestedAt`。当原生 Registry 报告 `killed` 时，使用完成时间填写 `cancel.confirmedAt`。重启后，进程内 Registry 只列出当前可见的作业，取消未知 ID 会被拒绝。

宿主用 `trainingGuard(session, jobId)` 核对运行中的训练作业和所属会话，把返回值作为 `ctx.schedule.batches.watchTraining` 的 `source.job`。守护对象只提供状态探测和原生取消。执行方负责终止进程树并确认资源释放。收到 `unknown` 时先核对原生作业和设备状态，禁止自动重启。

原生 JobView 尚无预算或成果引用关联。可选 `jobViewMetadata` resolver 仅用于提供明确关联；预算必须标注 `enforced` 或 `advisory`。缺少明确关联时省略字段。没有原生 JobId 的前台 GIS Tool 调用不是后台作业，不能通过本服务取消。

生产者提供的限额须为大于零的有限数，并带有受支持的预算来源。预算无效时返回 `budgetStatus: invalid`，同时保留原生作业状态和取消结果。

<a id="dev-note"></a>
## 开发备注

任务视图同时保留原生 `status`、公共 `commonStatus` 和失败或取消时的 `errorCode`。`jobViewMetadata` 提供关联的 `workflowStopReason` 时，独立的 `workflow` 结果采用同一套状态和错误码。各模块分别决定自身的结束状态。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

`@deepseek-ai/dsh-gis-job-management` 向宿主提供功能。调用方决定模型可见的内容。

#### 令牌影响

只有调用方加入请求的内容占用令牌。

#### KV 缓存影响

缓存复用取决于调用方的请求前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 可用性取决于当前配置及其工作区权限。
