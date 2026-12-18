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

- 新版直接读取原生事件对，独立于其他 GIS 工具。启用前装配 Session 持久化并绑定准确根目录。拒绝未知生产者版本。布局收据采用 PyQGIS 3.44.12-Solothurn 格式。不支持 TIFF 导出。仅验证文件头和字节。逻辑日志限 16 MiB、20000 条事件，使用本地未压缩日志。

- ZIP_STORED 成员按 64 KiB 分块，最多四项来源，清单限 64 KiB，额外空间限 128 KiB。执行器只读复核归档，确认 Session 文件版本后通过独占重命名发布。发布结果不明时暂停导出并先对账。预留以单进程内活动会话为界，要求单一所有者。跨进程协调、重启计费和阻塞内核调用的强制中止未覆盖。
