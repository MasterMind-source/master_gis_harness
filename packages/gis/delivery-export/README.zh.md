---
description: "按会话权限和额度交付可复核的本地 ZIP。"
kind: package-bundle
---

# GIS delivery export

[English](README.md) | 中文

## 概述

启用默认禁用的 Cordis 补丁，装配原生 Tools、工作区文件、fs、Session 持久化与沙箱策略。`workspaceRoot` 绑定当前会话独占、无嵌套的目录。配置[沙箱执行器](../sandbox-runner/README.zh.md)隔离创建 ZIP。`maxSourceBytes` 控制合计来源，`timeoutMs` 控制调用总时限。单件、单次、活动会话及总时限上限分别为 256 MiB、512 MiB、1 GiB 和 120 秒。部署可以收紧额度。

## 目录

- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="dev-note"></a>
## 开发备注

ZIP 收据的 `gis.receipt.v2` 卡片显示源文件和归档字节数。读回检查获准的 ASCII 成员名、大小、CRC 和摘要。打包仅证明字节完整性。

主产物类型必须获得生产者能力表中的 `delivery` 授权。仅通过预览收据校验无法将文件加入 ZIP。

使用 `bundle-typed-v2` 时，提供主文件路径、调用 ID 和同一来源会话的 1 至 7 个不同的 `additionalCallIds`。每个 GeoPackage 或 PNG 的回执都必须声明 CRS。ZIP 按序包含空间数据或地图图片、`report.json` 和 `MANIFEST_SHA256.json`。发布前，独立的只读沙箱进程逐项核验成员及两份 JSON 文档。回执列出 `members` 和 `manifest`。已核验事实中的归档摘要覆盖清单和所有成员字节。

宿主可向 `verifyDagRunDelivery` 提供工作流服务、Session 标识、运行 ID、调度器校验器和已授权的流式读取器。`verifyDagDelivery` 接收已从该宿主取得的回执束。两者都会计算读取字节的摘要、核对已记录的大小，并返回已校验回执及成员实测大小。宿主调用方固定交付文件，并在发布前调用 `current()` 检查运行是否变更。

<a id="model-experience"></a>
## 模型体验

### 归档回执

#### 模型看到的内容

调用 `gis.delivery.export` 时，给出带版本的成功 GeoPackage 或地图 PNG 的精确 callId、相对路径和全新 ZIP 文件名。同一 GeoPackage 可附 validationCallId。哈希匹配的 `map.produce` PNG 可单独交付。`map.export_layout` 专题包需同时提供 statisticsCallId 和 styleCallId，导出工具按路径和哈希核对统计、样式回执和共用的分区 GeoPackage。清单记录各成员的来源，包括 `data/zones.gpkg`、`data/zonal-statistics.json` 和 `map/style.json`。结果包含归档和清单摘要、消耗及封装检查。独立 QC 与科学适用性保持未验证。工作台按原生拒绝码选择重试策略。

#### Token 影响

调用追加路径、摘要和计数，包括以 KiB 计的工作进程峰值常驻内存 `usage.workerRssKiB`。归档字节留在工作区。

#### KV Cache 影响

回执追加到会话末尾，保留已有前缀。启用或停用工具会改变请求中的工具列表。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 使用本地未压缩会话日志，限 16 MiB、20000 条事件。拒绝未知生产者版本。布局收据要求 PyQGIS 3.44.12-Solothurn。导出工具检查回执中的 CRS 声明和文件头，不认证空间精度。

- ZIP_STORED 成员按 64 KiB 分块。类型化交付最多八项来源，旧模式最多四项。清单限 64 KiB，额外空间限 128 KiB。确认会话后通过独占重命名发布。发布结果不明时暂停导出并先对账。每个活动会话须由单进程管理预留，重启后预留失效。
