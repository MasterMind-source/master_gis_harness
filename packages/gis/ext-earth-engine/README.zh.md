---
description: "在隔离的 DSH profile 中校核并回收获批的 Earth Engine GeoTIFF 导出结果。"
kind: package-bundle
---

# Earth Engine 影像导出合同

[English](README.md) | 中文

## 概述

此离线候选实现了 `image_export_v1` 模板的请求校验、操作恢复和本地产物收取。它核对获批的资产、波段、感兴趣区、格网、目的地、本地输出和策略版本。GIS 插件包、工具和服务依赖均为零。

## 目录

- [配置与恢复](#profile-and-recovery)
- [本地产物收取](#local-artifact-collection)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="profile-and-recovery"></a>
## 配置与恢复

使用 DSH 原生 profile 插件管理器安装或移除候选包。profile 中的条目默认关闭。宿主核对已验证的授权后，库才生成传输计划。恢复入口使用 DSH Session 事件目录和原生持久化接口。宿主须声明 Earth Engine 事件，并在调用注入的传输层之前持久化和读回提交意图。若提交结束后操作身份仍未验证，随后的尝试需要显式恢复。对账会查询已记录的操作，取消请求须读到匹配的操作终态后才能确认。

首期使用固定北向上的 EPSG:4326 格网，其范围与请求的 CRS84 感兴趣区完全一致。请求预估像元和掩膜的字节上限，并核对配置限额。云端费用需要单独的策略。SDK 传输探针在无凭据、无外网的环境中使用本地 HTTP 记录器。


<a id="local-artifact-collection"></a>
## 本地产物收取

匹配的远端成功状态持久化后，宿主以原请求调用 `collectImageExport`。存储传输层在获批前缀下列出完整的单对象结果，将对象选择摘要写入 Session，再使用选定的 generation 和 generation 匹配条件实施有界范围读取。每个响应必须匹配所选对象、字节范围和总长度。回收器核对存储 CRC32C 并记录本地 SHA-256。

宿主提供 Session 工作区、原生 subprocess provider、固定版本的 Python 与 GDAL、bubblewrap 及显式的字节和时间限额。Linux 后端只读取暂存的 GeoTIFF 内部地理参考。获批目录约束波段描述、采样类型、单位、比例、偏移，以及有限 NoData 或内嵌数据集掩膜。校核比较 CRS、轴映射、像元定义、仿射和尺寸，再逐波段读取并记录有限有效像元数。

现有工作区 `runs` 目录需由宿主用户拥有，并限制其他用户写入。回收成功时使用 Linux 的 `renameat2` 和 `RENAME_NOREPLACE` 一次发布 TIFF 与收据。宿主在重命名目录前写入收据摘要，并在读回两份文件后记录发布检查点。如果发布响应中断，重试时会用先前的收据摘要核对已发布的文件，再在本地补齐发布检查点。发生目标冲突时保留现有目录。确认在发布前失败时清理私有暂存。遇到 `RECOVERY_REQUIRED` 时需要先对账本地状态再重试。


<a id="dev-note"></a>
## 开发备注

变更本地产物合同前，应复核原生 Session 检查点的兼容性和本地收据的恢复行为。

<a id="model-experience"></a>
## 模型体验

### 离线候选

#### 模型可见内容

候选关闭时，计划中的 `gis_ext_earth_engine.export_image` 工具不进入模型库存。

#### Token 影响

关闭的包增加的工具与结果 Token 数为零。

#### KV 缓存影响

关闭的包不改变模型请求的工具声明前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作


- 激活需要宿主凭据与授权桥、Cloud 项目、获批资产、导出范围及费用授权。
- 离线测试用本地传输替身和合成 GeoTIFF 验证接收已批准 EPSG:4326 格网上的单个整景 TIFF。云端交付、真实资产内容、分片 TIFF、Alpha 或外部掩膜，以及请求取消后远端仍完成操作的情况尚未验证。
