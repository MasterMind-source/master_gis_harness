---
description: "使用 SFCGAL 测量已批准的 WKT Point Z 对象之间的三维距离。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-3d-analysis

[English](README.md) | 中文

## 概述

使用 SFCGAL 测量已批准的 WKT Point Z 对象之间的三维距离。

## 目录

- [用法](#usage)
- [部署与合同](#deployment-and-contract)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

`three_d.analyze` 0.1.0 提供 `distance_3d`，接收两个已登记的 `POINT Z (x y z)` WKT 文件。每个文件含一个有限点，两个点使用同一个已登记的局部 XYZ 米制框架和具名高程参考。结果是模型坐标中的欧氏距离，测绘精度及现实准确性留待验证。

<a id="deployment-and-contract"></a>
## 部署与合同

在受信任的 DSH profile 启用默认关闭的组合包条目。配置绝对路径 `workspaceRoot`、独立的绝对路径 `runtimeRoot`、`frames` 和 `datasets`，可选设置 `timeoutMs`（500–10,000，默认 5,000）。框架登记 `id`、`verticalReference` 和 `source`。数据登记 `id`、工作区内相对 `.wkt` 路径、SHA-256 `revision`、`objectId`、`frameRef` 和 `source`。Session 需要对该工作区有写权限，且工作区含已有的 `runs` 目录。

环境使用 Fedora 43 x86-64、CPython 3.14、Bubblewrap 和固定 Fedora SFCGAL 2.0.0 构建（CGAL 6.0.1、Boost 1.83.0）。从签名核验通过的 SFCGAL 和 GMP C++ RPM 提取运行库，在 `runtimeRoot` 下放置名为 `libSFCGAL.so.2.0.0` 和 `libgmpxx.so.4` 的常规文件。发布包内的 `backend-profile.json` 记录核准的几何运行库摘要，其余动态依赖由 Fedora 提供。SFCGAL 通过独立安装按 LGPL-2.0-or-later 提供，上游亦使用 GPL 条款下的 CGAL 组件。 [Fedora SFCGAL 包](https://packages.fedoraproject.org/pkgs/SFCGAL/SFCGAL/fedora-43.html) · [SFCGAL 和 CGAL 许可](https://www.osgeo.org/projects/sfcgal/)

输入为 `schema_version: "1"`、`operation: "distance_3d"`、`model_a`、`model_b`、`tolerance_m` 和 `output_dir`。每个模型传 `dataset_ref`、`revision` 和恰含一个登记条目的 `object_ids`。每个输入限 512 字节，坐标绝对值最多 1,000,000 m，最多九位小数。容差用于数值一致性核验，范围 1e-9 至 1e-3 m。并发限一个隔离 worker，禁网，地址空间限 384 MiB，CPU 时间限 2 秒。排他发布的总输出限 16 KiB。`result.json`、`qc.json` 和 `receipt.json` 记录距离、检查和输入输出身份。

默认 `runtimeProfile` 为 `fedora43`。显式设置 `cgal60` 可选用 `backend-cgal60.json` 固定的 amd64 构建（SFCGAL 2.0.0、CGAL 6.0、GMP C++ 6.3.0），其余宿主库相同。两件运行库须另行部署，摘要不符即停止注册，无自动回退。

拒绝未知高程参考。QC 记录有符号高差 `delta_z_m`（B 减 A）、绝对残差与实际限差。限差取请求值与四倍机器精度相对检查值（下限 1e-15 米）中的较小值。重合点要求零距离。不做高程转换、剖面提取或网格生成。

结果记录包含有符号 XYZ 位移、以米计的水平距离和经批准的局部坐标框架。

工具返回 `evidence`，并将其 `gis.receipt.v2` 字段写入 `receipt.json`。工具消息保留会话和调用标识以及核验卡片所需的产物引用。每条核验事实均关联主产物的 SHA-256。工作进程通过资源 broker 申请一个 CPU 线程。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 三维点距离

#### 模型能看到什么

活动 Session 获得一个工具 schema。精简结果包括以米表示的距离、QC 和相对产物引用。

#### Token 影响

工具 schema 带来固定提示成本。输入坐标、后端元数据和哈希保留在授权的产物流程中。

#### KV Cache 影响

保持相邻轮次的工具集合稳定可复用工具 schema 前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 网格和模型包距离、投影及混合框架、闭合体积、实体相交和有限线段遮挡需分别验证。WKT 点距离计算无 GIS 插件依赖。
