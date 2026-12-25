---
description: "工作台组件 @deepseek-ai/dsh-gis-workbench-policy 的部署与使用说明。"
kind: package-reference
---

# GIS 工作台策略

[English](README.md) | 中文

## 概述

工作台组件 @deepseek-ai/dsh-gis-workbench-policy 的部署与使用说明。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

工作台保留工具直接返回或嵌入 `evidence` 的原生 v2 卡片。对于[支持的旧格式](../../gis/plugin-catalog/src/native-facts.ts)，工作台在工具消息中追加 `workbench`、`receiptVersion`、`verifiedFacts` 和 `deliveryCard`。这些字段占用上下文令牌，原始工具返回值和目录权限保持不变。交付仍需单独授权。

v1 读取器继续接受原制图和栅格代数结果。复合调用必须具备匹配的 v2 卡片。

预设在调用前检查工作区根目录与只读工具权限。只有开发配置可以用 `authoring` 启用源码试运行。

对工作流调用，守卫还核对目录中的工具归属、读写权限及声明的工作区或会话授权范围。工作区路径必须是相对路径，不能穿越父目录或符号链接。资产导入工具负责核验运营方配置的独立导入根目录。守卫未放行或预设已卸载时，工作流工具无法执行。

<a id="dev-note"></a>
## 开发备注

启用 `authoring` 时，预设通过 `bindWorkbench(scope)` 绑定可用的宿主服务 `gisExtensionAuthoring`。服务或预设卸载时，调用该方法返回的清理函数。预设也提供离线源码试运行。

`producerReceiptV1` 读取历史原生格式。`producerReceipt` 还支持 `gis.receipt.v2`，根据记录的读回数据重算事实和交付卡片。读取器按生产者格式核验调用身份和状态。网络构建、包含弧段区间的可达性分析及缺少调用标识的网格清理摘要需要调用方提供已授权读取的配套文件内容。未知生产者、配对不唯一或卡片不一致时拒绝认证。消费者仍需核验当前文件字节。`GisErrorTaxonomy` 提供重试指引并限制监控动作。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

`@deepseek-ai/dsh-gis-workbench-policy` 向宿主提供功能。调用方决定模型可见的内容。

#### 令牌影响

只有调用方加入请求的内容占用令牌。

#### KV 缓存影响

缓存复用取决于调用方的请求前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 可用性取决于当前配置及其工作区权限。
