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

<a id="public-dataset-download"></a>

### 公共数据集下载

`publicDatasetDownload.timeoutMs` 启用宿主侧的 `gis_public_dataset_download`，并设置以毫秒计的传输时限。独立策略 `publicDatasetDownloadPolicy` 默认为 `bounded-auto`，自动放行符合限制的下载。在预设或启动器策略中显式设为 `ask` 时，须以 `allowed-once` 单次批准 URL、工作区路径和字节上限。LiveShare 查看者无法调用工具或授予批准。在 `ask` 模式下，若禁用了审批提示，工具返回 `PERMISSION_DENIED` 和双语指导。等待用户启用审批后再申请。

工具通过[仅公网 HTTPS](../../web/web-fetch-http/README.zh.md#use-this-package)下载，支持 `.csv`、`.tsv`、`.json`、`.geojson` 和 `.txt`，并要求内容类型匹配。工具将文件与 JSON 伴随文件写入 `downloads/public/`，拒绝穿越符号链接或覆盖已有目标。每个文件上限为 8 MiB，每个工作区配额为 64 MiB（含伴随文件和临时文件），最多同时下载两项。

下载通过校验后，工具才会创建缺失的父目录。发布失败时，回滚会移除临时文件和本次下载已发布的数据集或伴随文件。所有父目录都会保留，包括为本次下载创建的目录。卸载预设会取消在途下载，并等待文件操作和回滚结束。

结果与伴随文件均记录 `untrusted: true`、下载数据的处理提示、源 URL、最终 URL、内容类型、字节数、下载时间和 SHA-256 摘要。下载内容仅作为数据使用，并独立核实来源的权威性。将返回的工作区路径和 SHA-256 传给 [`map.statistics.chart`](../../gis/map-statistics/README.zh.md#usage)，可在渲染受支持的 CSV、JSON 或 GeoJSON 输入前校验字节完整性。

<a id="dev-note"></a>
## 开发备注

启用 `authoring` 时，预设通过 `bindWorkbench(scope)` 绑定可用的宿主服务 `gisExtensionAuthoring`。服务或预设卸载时，调用该方法返回的清理函数。预设也提供离线源码试运行。

`producerReceiptV1` 读取历史原生格式。`producerReceipt` 还支持 `gis.receipt.v2`，根据记录的读回数据重算事实和交付卡片。读取器按生产者格式核验调用身份和状态。网络构建、包含弧段区间的可达性分析及缺少调用标识的网格清理摘要需要调用方提供已授权读取的配套文件内容。未知生产者、配对不唯一或卡片不一致时拒绝认证。消费者仍需核验当前文件字节。`GisErrorTaxonomy` 提供重试指引并限制监控动作。

对于 `map.produce_cartography`，`producerReceipt` 只接受原生 v2 结果。将获准读取的 `production.json` 字节作为第五个参数传入即可核验当前清单。仅查到回执不能授权访问成员。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

启用下载后，模型可见 `gis_public_dataset_download`，并在调用成功时收到 `relativePath`、`sourceUrl`、`finalUrl` 和 `sha256`。结果仅包含元数据，数据集字节保存在工作区。

#### 令牌影响

启用的工具声明和呈现的结果元数据占用上下文令牌。

#### KV 缓存影响

缓存复用取决于调用方的请求前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 可用性取决于当前配置及其工作区权限。
- 安全写入数据集需要具备 procfs 的 Linux 宿主。其他宿主返回 `UNSUPPORTED_HOST`。
