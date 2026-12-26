---
description: "GIS 工作台内容中心的会话清单与受控操作。"
kind: package-reference
---

# GIS 内容中心

[English](README.md) | 中文

## 概述

宿主所有者可在内容中心查看会话中的六类 GIS 内容。每项内容显示来源、信任域、健康状态、可用的诊断原因、各项生命周期状态及变更生效时机。

## 目录

- [工作台组合](#workbench-composition)
- [模型体验](#model-experience)
- [已知限制与延期事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

<a id="workbench-composition"></a>
## 工作台组合

当配置档包含 GIS 工作台包时，Web 包挂载宿主端和浏览器入口。该组合禁用 DSH 通用插件管理器。此包没有配置字段。宿主端和客户端共用 `@deepseek-ai/dsh-gis-content-center/types` 导出的清单与操作数据类型。

会话头部显示当前部署包修订和 Doctor 报告的降级或受阻能力数量。点击即可在右侧栏打开内容中心。部署或生命周期状态变化后，可刷新清单。Doctor 报告 CPU 能力层级降级或受阻时，已挂载的 GeoAI 实验室会显示对应状态和诊断代码。面板会标明暂不可用的分类，刷新失败时仍显示上次清单。

可为下一轮选择 Lib 工具、查看资产包详情、按现有允许列表重新扫描工作区技能，以及重新连接或断开 MCP 连接器。资产的激活和安装状态在资产标签页中更改。会话授权仅供查看。会话可在可写工作区使用开发试运行工具时，清单会显示开发授权，即使 GeoAI 实验室未挂载。

扩展操作会将目标和当前快照写入未发送的聊天草稿。审阅并发送草稿以请求 `gis_extension_manage`，然后决定是否批准工具调用。

<a id="model-experience"></a>
## 模型体验

### 清单类型

#### 模型可见内容

两个 `apply` 入口均不注册工具、提示词或模型上下文。扩展操作草稿提交后，以用户消息的形式提供给模型。

#### 令牌影响

挂载此包不增加模型令牌。

#### KV Cache 影响

挂载此包不影响请求前缀。

## 已知限制与延期事项

<a id="known-limitations-and-deferred-work"></a>

- 清单反映最近一次读取完成时的状态。起草扩展操作需要空白的聊天输入框。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文，点击展开</summary>

无。

</details>
