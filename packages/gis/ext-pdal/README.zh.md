---
description: "通过 PDAL 计算已授权 LAS 的 X、Y、Z 统计并核对结果。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-ext-pdal

[English](README.md) | 中文

## 概述

通过 PDAL 计算已授权 LAS 的 X、Y、Z 统计并核对结果。

## 目录

- [用法](#usage)
- [配置并运行](#configure-and-run)
- [读回统计和收据](#read-the-statistics-and-receipt)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

此可选 Host 插件注册 `gis_ext_pdal.run`，提供固定的 `las_xyz_stats_v1`。已验环境为 Fedora 43 x86-64，使用 PDAL `2.9.3-1.fc43`、Bubblewrap、util-linux 和 GNU coreutils。插件使用 DSH 原生 Session、沙箱策略和本地子进程服务，GIS 插件依赖为零。

<a id="configure-and-run"></a>
## 配置并运行

将 `workspaceRoot` 设为可写 Session 工作区的规范路径，并创建实际的 `runs` 目录。在 `datasets` 登记获准 LAS 的工作区相对 `path`、小写十六进制 `sha256` 与来源 `source`。将 `binarySha256` 和 `librarySha256` 设为已批准的 `/usr/bin/pdal` 和 `/usr/lib64/libpdalcpp.so.19` 哈希。注册时在禁网命名空间中检查版本和三个阶段。原件字节或已批准的部署变更后需更新登记。

调用时传入 `recipeId`、已登记的 `input` 路径和 `runs` 下未使用的 `output` 目录名。接受未压缩的 LAS 1.2 点格式 0 或 1、精确记录长度和米制 EPSG:26918 GeoTIFF 键配置。原件可携带两种固定长度的 NIIRS10 测量记录和已验的 148 字节测量附加区。读取器的临时副本保留原始点记录并移除全部 VLR，处理前独立检验 GeoTIFF 键。X 为东坐标，Y 为北坐标，Z 保留源坐标。结果仅在已批准的键明确声明时记录高程单位。高程基准保持未知。

默认上限为 32 MB、50 万点和 30 秒。部署可降低上限，输入和点数最多可设为 64 MiB 和 100 万点。同一时间只运行一次固定流式管线 `readers.las → filters.stats → writers.null`。进程只读访问快照，有一个至多 1 MiB 的可写元数据文件，地址空间上限为 512 MiB。工具只接收三个参数，拒绝传入管线、远程 URL、路径越界和覆盖输出。

<a id="read-the-statistics-and-receipt"></a>
## 读回统计和收据

工具返回各轴的全量点数、最小值、最大值和均值。Host 按 PDAL 元数据的打印精度与独立 LAS 记录遍历交叉核对，再一同发布 `statistics.json` 和 `receipt.json`。版本 1 收据记录原件、读取器快照、部署、请求、资源上限与哈希。工具结果包含收据路径和哈希。使用者可独立核验两个文件，并从收据读取来源和质控方法。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 本地 LAS 统计

#### 模型可见内容

Recipe、逐轴统计、CRS 和单位、质控状态及收据引用。拒绝调用返回有界错误。

#### Token 影响

三个轴的摘要与收据引用均有界。点记录和后端元数据保存在模型上下文之外。

#### KV Cache 影响

已启用工具的 schema 加入请求工具集合。结果进入普通工具历史。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 工程读回覆盖已经实测的 LAS 配置与输出精度。科学验证为 `UNVERIFIED`。LAZ、COPC、其他 CRS 配置、分类、远端输入、任意过滤器、Windows 和通用 PDAL 执行需分别验收。插件包使用本地安装的后端，无 PDAL 二进制。已批准的运行环境可设置 `DSH_GIS_PDAL_BACKEND_READY=1` 执行无密钥 SDK 重放。 [SDK 重放](../../../snapshots/sdk/gis-ext-pdal/snapshot.yml)
