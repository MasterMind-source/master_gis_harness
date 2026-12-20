---
description: "使用 HC3 协方差拟合普通最小二乘模型，读回 GeoTIFF 验证叶绿素 a 预测值。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-stat-regression

[English](README.md) | 中文

## 概述

对横截面数据拟合带截距的普通最小二乘模型，使用 HC3 协方差。配置 GDAL 后，可准备叶绿素 a 训练数据，并用独立样本核验交付的预测栅格。拟合本身只报告样本内关联。

## 目录

- [部署与合同](#deployment-and-contract)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="deployment-and-contract"></a>
## 部署与合同

残差诊断只传 `composite`。在 `inputs` 中提供一个 `assets/` JSON 路径，用 `options.sha256` 锁定输入，在 `output` 中指定新 `runs/*.json`。按行提供自变量矩阵 `x`、响应值 `y` 和互异的平面坐标 `coordinates`。卡片显示 R²、RMSE、有向最近邻 Moran’s I（等距取首行）、学生化 Breusch–Pagan LM 和截距在前的 HC3 标准误，保留 12 位小数。统计量无定义时调用失败。

在配有 Bubblewrap 和本地子进程服务的 Linux x86-64 主机上启用默认停用的组合包条目。将 `workspaceRoot` 指向包含 `assets/` 和 `runs/` 的可写 Session 规范目录。Session 的 cwd 和沙箱工作区必须均与该目录相同。`timeoutMs` 取 500 至 15000 的整数，默认 8000。

将 `runtimeRoot` 指向工作区外的独立规范目录。使用 CPython 3.14.5，按 `lib/backend-requirements.txt` 用 pip 的 `--require-hashes --only-binary=:all: --target /absolute/runtime` 参数安装轮子。启动时核验发行包版本（包括 statsmodels 0.14.5、NumPy 2.3.5）、两份 OpenBLAS 哈希及 HC3 控制样例。工作进程以只读方式挂载该目录，查找依赖时优先于系统包。在 `L1_OCI` 下，工作进程从 `gis-oci-cpu:v7` 内的 `/opt/venvs/stat-regression` 加载并核验依赖。

仅安装轮子时启用 `spatial.regression.fit`。要启用两项栅格工具，还需在 `runtimeRoot/osgeo` 提供兼容的 GDAL Python 绑定，在 `/usr` 提供系统 GDAL 库（已测试 3.11.5）。此时启动还需通过 GTiff 驱动与两个工作目录的检查。探针失败时不注册工具。

### 拟合已登记的设计

传入 `model: ols_hc3`、`data` 文件引用、附证据引用的 `assumptions`、介于 0 和 1 之间的 `alpha`、`multiple_testing: holm_all_parameters` 和未占用的 `output_name`。文件引用包含工作区 `assets/` 下的相对路径 `ref` 及小写十六进制 `sha256`。入口拒绝符号链接、硬链接和只读 Session，拟合前对表格与两份收据取快照。

- `regression-data/1` 包含 `schema_id`、唯一观测 `ids`、数值响应 `y`、定宽预测矩阵 `X`、`features`、`response_name`、`response_unit`、`sampling_unit`、`observation_window`、`missing_policy: reject` 和 `encoding_receipt`。行顺序保持输入 ID 顺序。支持 3–2,000 行和 1–32 列预测变量，行数须大于拟合参数数目。每个特征记录 `name`、`unit`、`source_field`、`encoding: numeric_identity`、空 `levels` 和 null `reference_level`。
- `regression-encoding/1` 包含 `schema_id`、`status: completed`、与数据一致的 `features`、`response_field`，以及记录 `id`、`source`、`license` 和 `sha256` 的 `sources`。
- `regression-assumptions/1` 包含 `schema_id`、`status: completed`、`basis` 和 `declaration`。声明对应请求中的 `sampling`、`innovation`、`exogeneity` 和 `mean_specification`。推断要求独立横截面抽样、误差独立、声明外生性和预先指定线性均值。假设未知或不适用于推断时仍提供系数及拟合值，推断字段设为 null。重复或聚类抽样会被拒绝。

拟合摘要、系数、拟合 CSV、QC 和版本化收据一起发布到 `runs/<output_name>/`。收据绑定输入、后端、调用和输出哈希。独占发布保护已有结果。插件新增 GIS 包和服务依赖均为零。 数据表上限为 2 MiB，每份证据上限为 64 KiB。worker 禁网，同时执行一个调用，地址空间上限为 1 GiB，CPU 时间上限为 8 秒。调用墙钟预算默认 8 秒。若收到取消时发布已成功，返回 `OUTPUT_COMMITTED` 和收据引用。

### 准备和验证叶绿素 a 数据

调用 `spatial.regression.prepare_from_samples` 时传入 `samples` 和未占用的 `output_name`。在 `assets/` 下提供用哈希绑定的 `raster-samples/1` 训练文件，含 3 至 2,000 个不同 ID、实测值与单位、投影坐标、来源收据和有效的 B3 > 0、B4 ≥ 0。适配器保持行序，记录采样文件、栅格和源表哈希。三个拟合输入及其清单一起发布至 `assets/<output_name>/`。拟合时直接传入返回的 `data` 和 `assumptions`。四项假设均为 `unknown`。

调用 `spatial.regression.validate` 时保留训练表和编码文件。传入带拟合收据路径 `runs/<fit>/manifest.json` 和 SHA-256 的 `manifest`，用 `samples` 引用同一景影像上与训练点分离的验证点，用 `prediction` 引用最终单波段 Float32 或 Float64 GeoTIFF（.tif 或 .tiff，最多 128 MiB），另设未占用的 `output_name`。两个验证输入均从 `assets/` 暂存。实测单位、坐标参考系和网格须一致。

预测输入也支持 `assets/` 路径、完整的 `gis_format_decode` 收据或简写 `geotiff` 引用。工具核验解码引用的 SHA-256，并在结果和验证清单记录 `decodedSources`。插件可设置 `memoryTierGiB`（1、2 或 4）及 `stagingBytes` 以限制沙箱资源。使用获准的空间归因或其他回归扩展时，调用 `gis_extension_run_operator` 并传入其公布的标签，例如 `stat.regression`。扩展描述符指定离线镜像。

每个有效像元的存储值须等于截距加斜率乘以所配置的波段比值 后按栅格精度舍入一次的结果。遇到 NoData、错位或 `PREDICTION_MISMATCH` 时不发布结果。重试前先核对交付文件与系数。指标使用实际像元值。`R2_corr` 为皮尔逊相关系数的平方，`R2_1to1` 为 1 减去误差平方和与实测总离差平方和之比。RMSE 和 MAE 使用实测单位。`runs/<output_name>/` 下的收据和 `residuals.json` 保留角色、原始 ID、源行号、实测减预测的残差及方程预测值。

将 `assetRegistryRoot` 设为资产注册表目录即可启用已安装的配置。使用[内置配置](src/dataset-profile.json)作为 `dataset-profile` 包的 JSON 模板。选择已安装配置时，提供 `profileId`（包根目录下去掉扩展名的 JSON 文件名）、`profilePack` 和完整的 `assetSnapshotDigest`。省略这些字段时使用摘要固定的默认配置。显式选择时，回执记录快照摘要和配置文件的 SHA-256。

配置可约束拟合的目标和有序特征名称、收紧诊断阈值，并为栅格样本准备和验证指定分子波段、分母波段与响应变量名称。默认栅格工作流使用 Chl-a 和 B4/B3。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 样本准备、OLS 拟合与验证

#### 模型看到什么

准备阶段返回文件引用和声明。拟合返回计数、训练 R²、推断资格与文件引用。验证返回四项指标、`max_abs_difference` 及带 SHA-256 的引用。逐点记录保留在文件中。

#### Token 影响

除数值和引用长度外，工具返回大小独立于样本数和预测变量数。

#### KV 缓存影响

工具无需额外缓存设置。摘要和文件引用进入常规 Session 历史。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- HC3 推断要求误差相互独立。拟合保留 `out_of_sample_validation: NOT_RUN`。只有独立验证工具评估留出点的像元。上述检查无法证明因果关系或科学有效性。
- 栅格流程为一个波段比值拟合斜率和截距。数值拟合不支持分类特征、权重、SAR、SEM、MGWR 或直接读取几何。
