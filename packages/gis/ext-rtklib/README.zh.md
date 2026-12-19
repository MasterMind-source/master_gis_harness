---
description: "使用 RTKLIB 执行已授权的离线 GPS 定位并导出解算结果。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-ext-rtklib

[English](README.md) | 中文

## 概述

使用 RTKLIB 执行已授权的离线 GPS 定位并导出解算结果。

## 目录

- [用法](#usage)
- [部署与调用](#deploy-and-invoke)
- [配方选择](#recipe-selection)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下说明部署要求和结果的核验方式。

`gis-ext-rtklib@0.1.0` 注册 `ext.rtklib.submit`。调用在原生 DSH 会话中同步运行，发布原始 RTKLIB 解、逐历元 JSON 和带版本的收据。

<a id="deploy-and-invoke"></a>
## 部署与调用

在包含原生会话、工具、沙箱策略和本地子进程服务的 DSH 0.2.2-rc.1 中安装此包。准备已审核的 Linux x86-64 `rnx2rtkp`，构建源为 RTKLIB 官方 `v2.4.3-b34` 的提交 `180043ee24b6d2b168f98b64be15f69d50046b1a`。插件核验二进制 SHA-256 `bc22e5f2b8ca860842f6faa461cc3db8bc704097bcb7ac8eb65c6e46af4690ba`。构建使用 Fedora 43 GCC 15.3.1、`-std=gnu11 -O2 -DNFREQ=3 -DNEXOBS=0`、系统 glibc 和 libm。运行时使用 CPython 3.14、Bubblewrap 和 GNU coreutils。MIT 插件包之外单独提供 BSD-2-Clause 二进制。[RTKLIB 源码与许可证](https://github.com/tomojitakasu/RTKLIB/tree/v2.4.3-b34)

配置规范的绝对路径 `workspaceRoot` 和 `backendPath`，并提供 `datasets` 数组。每项包括 `id`、`station`、`source`、`sourceVersion`、`terms` 以及 `observation` 和 `navigation` 对象。每个文件对象使用 `assets/` 下的相对 `path` 和小写 `sha256`。在部署中批准具体的 OBS/NAV 文件对，创建 `runs/` 并允许会话写入工作区。

```json
{"dataset":"gsi-0759","output":"runs/gsi-single"}
```

默认方案使用普通 GPS RINEX 2.10、显式 GPST、L1 C1 伪距、广播星历和电离层改正、Saastamoinen 对流层模型及 15 度高度角掩膜。观测文件头可在 C1 之外携带 L1、L2 和 P2 字段。默认解算使用 C1。卫星列表须能容纳在一行历元头中。每个输入最多 4 MiB，24 小时内最多 4,096 个观测历元，最多 4,096 条 NAV 记录。沙箱关闭网络，限制 CPU 和内存，发布前时限为 15 秒。

默认调用同时发布原始 `solution.pos`、解析后的 `positions.json`、`summary.json`、实际使用的 `gps-single.conf` 和 `receipt.json`。位置使用以米为单位的 ECEF X、Y、Z 和 GPST 时间戳。`covarianceM2` 按 xx、yy、zz、xy、yz、zx 排列，由 RTKLIB 舍入后的标准差和交叉协方差的带符号平方根计算。每个解算时间戳须在 50 毫秒内唯一对应一个观测时间戳。接收机钟差改正时保留两个时间戳。输出保留无解历元和 RTKLIB 质量码 5，参考框架实现与天线参考点均记为未验证。已有运行目录受保护。取消时等待工作进程停止。取消与发布同时发生时，`OUTPUT_COMMITTED` 指向已发布的收据。`OUTCOME_UNKNOWN` 会阻止该插件实例继续调用，直至检查完成。

<a id="recipe-selection"></a>
## 配方选择

选择 `static` 或 `kinematic` 进行差分定位。使用与流动站观测相同的路径和 SHA-256 字段登记独立的 `baseObservation`。两份输入都需要 GPS L1 相位以及重合的观测时段。基准站文件头提供其近似 ECEF 位置。选择 `quality_summary` 获取单点解质量报告，或选择 `kml_export` 从通过检查的 ECEF 坐标生成 KML 几何。

调用时传入 `recipeId`、工具定义中显示的内置 `assetSnapshotDigest` 和可选 `parameters`。使用外部配方包时，先在部署配置中设置 `assetRegistryRoot` 并提供资产注册表，再使用包中的配方 ID 和对应快照 SHA-256。Host 与工作进程分别核验该版本。外部配方可为已声明的操作设置默认值和边界，每个值仍须满足适配器上限。收据记录配方 ID、配方哈希和快照摘要。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### GPS 单点解

#### 模型可见内容

`ext.rtklib.submit` 返回已授权的文件对 ID、后端配置、历元和卫星数量、首个 ECEF 向量以及逐历元文件和收据的引用。

#### 令牌影响

响应大小有上限。逐条坐标和协方差记录保留在产物中。

#### KV 缓存影响

启用组合包会新增一个工具声明。每次调用向会话历史追加一条大小受限的工具结果。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 接收机天线标定、精确参考框架实现、外业精度、其他 RINEX 版本和星座、PPP、实时流及持久后台任务需要单独验证。已发布的解算结果用于探索。
