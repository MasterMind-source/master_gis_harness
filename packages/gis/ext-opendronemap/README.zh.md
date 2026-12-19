---
description: "使用 OpenDroneMap 检查已授权的 JPEG 并生成有资源上限的重建产物。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-ext-opendronemap

[English](README.md) | 中文

## 概述

使用 OpenDroneMap 检查已授权的 JPEG 并生成有资源上限的重建产物。

## 目录

- [用法](#usage)
- [部署与合同](#deployment-and-contract)
- [配方选择](#recipe-selection)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

`ext.opendronemap.inspect_dataset` 执行固定的 ODM 3.6.2 `dataset` 阶段，返回 ODM 接纳的授权 JPEG、栅格尺寸和收据。组合包条目默认停用。

<a id="deployment-and-contract"></a>
## 部署与合同

配置 `lib/backend-profile.json` 锁定的 linux/amd64 OpenDroneMap OCI 镜像。按摘要获取、核验 OCI 布局，并用 umoci 等 OCI 解包器以非特权身份展开。在受信任的 DSH profile 中，令 `runtimeRoot` 指向工作区外的 rootfs，`workspaceRoot` 指向可写 Session 工作区。执行前核对版本和核准的上游运行文件。Native subprocess 和 bubblewrap 提供只读根文件系统、独立网络命名空间及限额临时挂载。保留同一已核验镜像中的 `usr` 和 `code` 目录，确保虚拟环境使用匹配的解释器。

登记批准的 `datasets`，每组含唯一 `id`、`source`、`license` 和 3 至 12 项 `images`。每项影像含工作区 `assets/` 内的相对路径和 SHA-256。操作方通过配置授予访问。工具接收 `dataset_ref` 和未占用的 `output_name`，工作区须已有 `runs/`。worker 仅接触以生成名称标识的私有只读快照，检查 JPEG 解码和尺寸后与 ODM 数据集清单核对。

每张影像上限 8 MiB、2,400 万像素，整组上限 48 MiB、1.2 亿像素。worker 配置一条 ODM 工作线程，设置 16 MiB 项目 tmpfs、48 MiB 临时 tmpfs，以及逐进程的地址空间、CPU 时间和文件大小上限。墙钟 `timeoutMs` 默认为 15,000，可设 1,000–30,000。宿主同一时间执行一个调用，取消时等待隔离进程退出。

在 `runs/<output_name>/` 一并发布 `dataset.json` 清单和 `receipt.json`。收据包含输入哈希、后端镜像摘要和输出哈希。发布记录排除 EXIF 和坐标。发布已成功时收到取消，工具返回 `OUTPUT_COMMITTED` 及收据引用。

可用 `expected_inputs` 提交筛选得到的完整 JPEG 集合，逐项提供 Session 相对路径和小写 SHA-256。顺序不限。集合不匹配时，工具在读取影像或创建输出前返回 `INPUT_SELECTION_MISMATCH`。工具只读取已批准的文件，并在收据中记录核实后的哈希。

<a id="recipe-selection"></a>
## 配方选择

选择 `orthophoto`、`dsm`、`dtm`、`dense_pointcloud`、`textured_model` 或 `quality_report` 可请求对应的 GeoTIFF、LAZ、带纹理模型 ZIP 或 PDF。栅格配方的 `resolution_cm` 以厘米计。配方将数据集清单、产物和收据一起发布。产物可能包含地理坐标。可用 `recipeTimeoutMs` 单独设置重建和导出的时限。

调用时传入 `recipeId`、工具定义中显示的内置 `assetSnapshotDigest` 和可选 `parameters`。使用外部配方包时，先在部署配置中设置 `assetRegistryRoot` 并提供资产注册表，再使用包中的配方 ID 和对应快照 SHA-256。Host 与工作进程分别核验该版本。外部配方可为已声明的操作设置默认值和边界，每个值仍须满足适配器上限。收据记录配方 ID、配方哈希和快照摘要。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### ODM 数据集检查

#### 模型看到什么

结构化结果包含数据集 ID、接纳的影像数、总像素数及清单和收据引用。

#### Token 影响

除数值和引用的长度外，工具返回大小固定。

#### KV 缓存影响

检查使用常规 Session 历史，无需新增缓存设置。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 重建配方受隔离工作进程的存储、内存和时间预算限制。接纳图像仅能确认数据集已读取，科学验证仍为未评估。控制点处理与异步任务持久化留待后续验证。OpenDroneMap 由独立的 AGPL-3.0-only 镜像提供。
