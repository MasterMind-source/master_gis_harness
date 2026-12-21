---
description: "工作台组件 @deepseek-ai/dsh-gis-stat-interpolation 的部署与使用说明。"
kind: package-bundle
---

# GIS 点观测插值

[English](README.md) | 中文

## 概述

工作台组件 @deepseek-ai/dsh-gis-stat-interpolation 的部署与使用说明。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

本包唯一拥有的 Tool 是 `spatial.interpolate`。它使用固定的 `gdal_grid:invdistnn` IDW 算法处理命名的 2D GeoPackage 点图层，并在新的 Session 相对输出目录写入 `prediction.tif`、`summary.json`、`validation.json` 和 `run-manifest.json`。结果仅供探索，不构成科学、监管或业务认证。

原生插件配置必须指定 `python`、规范化的 `trustedRoots`，以及有限的 `maxFileBytes`、`maxSamples`、`maxCells`、`maxHullChecks`、`maxOutputBytes`、`memoryBytes` 和 `timeoutMs`。该工具要求 GDAL 3.11+、NumPy Python 绑定、GEOS、libseccomp 和 Linux `renameat2(RENAME_NOREPLACE)`。通过现有部署 profile 启用 Cordis bundle 项，并遵循 Session sandbox 策略；本包不增加 Plugin registry 或执行服务。

使用单图层 GeoParquet 时，以文件名主干作为图层名，并部署包含 Parquet 驱动的 GDAL。可传入 Session 相对路径、完整的 `gis_format_decode` 收据，或带单个文件 SHA-256 的简写 `geoparquet` 引用。工具结果和清单在 `decodedSources` 中记录已核验的引用。插件配置可选填 `memoryTierGiB`（1、2 或 4）及 `stagingBytes`。使用获准的克里金扩展时，调用 `gis_extension_run_operator` 并传入其公布的能力标签，例如 `stat.interpolation`。

请求需声明输入路径、准确的存储图层与数值字段、匹配的投影 EPSG CRS、值单位、观测支撑、范围、像元大小、重复与缺测策略、外推规则、IDW 幂次/邻域和空间分块交叉验证折数/块大小/种子。XY CRS 轴单位必须为米或英尺。数值、范围、像元大小和搜索半径不会自动换算或重投影。范围必须可被北向方形像元精确整除。精确重复坐标会被拒绝；缺失值默认拒绝，只有显式设置 `missingPolicy=exclude` 时才会排除，并记录计数。其他算法参数、方法、掩膜和外推选项均会拒绝。

预测仅覆盖位于样本凸包内的像元中心。输出记录输入及输出 SHA-256、CRS/单位、GDAL 后端/版本、算法参数、样本计数、网格仿射变换、掩膜计数，以及确定性的分块折偏差、MAE、RMSE 和覆盖率。交叉验证只在留出点上计算；位于训练凸包或搜索半径之外的点会降低覆盖率，并仍计入分母。低误差或高覆盖率不能证明科学有效。

校验 `validation.json` 后，收据将汇总 RMSE、MAE 和偏差的 `metricFacts` 绑定到文件的 SHA-256。与克里金法比较时，在 `observations.json` 中使用相同的观测、`crs`、`valueField`、`observationSupport`、`valueUnit` 和 `validation`，并将范围的前两个坐标作为 `origin` 写入 `validation`。数据集和分折摘要覆盖排序后的观测、分块参数及每折实际评分的站点。未配置验证时，克里金法仅以目标点集的预测均值作为比较指标。

Worker 通过 `workspaceFiles` 快照输入，使用固定参数的受管子进程并实施网络、资源和时限限制，回读校验 GDAL 输出，再以不替换方式原子发布完整输出目录。取消和超时会等待子进程退出。进程失败或退出状态未知时不得覆盖输出；重试前检查 Session 目录和 manifest。

工作进程将单个输出文件大小限制在 128 MiB 和继承的文件大小硬限制两者的较小值内。沙箱可设置更低的上限。

部署最多接收 8,192 条观测。工具仍拒绝同址记录。获准单独预处理后，先核对来源声明，再将坐标、值、坐标系、单位、时间和观测支撑传入 `scripts/prepare_sites.py` 的 `prepare_sites`。显式指定 `duplicate_policy="mean"` 时，先执行缺测策略，再对精确同址记录求均值。保留分组数量、总体标准差及原始和派生图层摘要。仅将唯一站点交给 IDW，重新检查训练几何和覆盖率。

<a id="dev-note"></a>
## 开发备注

无。

## 核验回读

GeoTIFF 回读检查像元、NoData、坐标参考系和单位。独立的 IDW 计算抽查邻居选择明确的像元中心。会话回执把有效及 NoData 像元计数绑定到 prediction.tif。validation.json 保存空间分块验证。 资源代理按单线程 CPU 工作负载准入。

<a id="model-experience"></a>
## 模型体验

### 请求上下文与条件

#### 模型可见内容

模型只看到一个 `spatial.interpolate` Tool，并收到指向预测栅格和三个来源/验证文件的探索性收据。

#### Token 影响

收据的 `cv.metrics` 提供汇总误差，`cv.per_fold` 提供 3–20 折摘要。每组列出有预测和无预测的留出样本数、测试样本总数和覆盖率。偏差（预测减观测）、MAE 和 RMSE 仅按有预测值的留出样本计算，单位为 `cv.unit`，没有预测值的折返回空误差。栅格有效像元和总像元分别见 `validCells` 和 `totalCells`。像元值和分块明细保留在工作区。

#### KV Cache 影响

本包不修改系统提示上下文。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- **探索性科学范围** — 不支持趋势、各向异性、克里金、自动选模、测量不确定性、屏障、掩膜和领域不连续。块交叉验证无法证明样本独立，因为空间相关长度未知。
- **本机原生依赖** — 本包不安装 GDAL 或替换后端；部署方须核实 GDAL 构建、链接驱动、Python ABI 和许可证。
