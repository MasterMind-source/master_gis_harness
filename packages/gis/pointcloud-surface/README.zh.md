---
description: "工作台组件 @deepseek-ai/dsh-gis-pointcloud-surface 的部署与使用说明。"
kind: package-bundle
---

# `@deepseek-ai/dsh-gis-pointcloud-surface`

[English](README.md) | 中文

## 概述

工作台组件 @deepseek-ai/dsh-gis-pointcloud-surface 的部署与使用说明。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

首个交付切片只提供 `pointcloud.surface` 的 `dsm` 操作：使用 PDAL 2.9.3 `writers.gdal` 的 `max` 聚合，在显式网格、半径、投影米制 CRS 和 NoData 合同下生成 GeoTIFF。输入来自授权 Session 工作区，输出为不可覆盖的新文件，并返回包含哈希、网格 元数据和独立读回结果的收据。

0.1.0 不启用 DTM/CHM。科学有效性、树冠解释、地面分类质量和 Windows 运行仍分别标为 `UNVERIFIED`/`NOT_RUN`。

边界在指定分辨率下必须覆盖整数个像元。工作进程核对文件嵌入的米制投影坐标参考系统。若 LAS 或 LAZ 没有嵌入坐标参考系统，`crsEvidence` 为 `CALLER_DECLARED`。工作进程重新读取网格，核对 NoData 和像元高程的取值范围。高程保留输入的垂直参考。

<a id="dev-note"></a>
## 开发备注

`gis.receipt.v2` 结果包含 `verifiedFacts` 和确定性生成的 `deliveryCard`。读取 `extentWidthM` 和 `extentHeightM` 可获得已发布网格的宽高，单位为米。列数、行数和分辨率取自 GDAL 读回。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `pointcloud.surface` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 可用性取决于当前配置及其工作区权限。
