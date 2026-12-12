---
description: "使用 statsmodels HC3 协方差拟合横截面普通最小二乘模型。"
kind: "package-reference"
---

# @deepseek-ai/dsh-gis-stat-regression

[English](README.md) | 中文

`spatial.regression.fit` 对一组预先声明的横截面数据执行带截距的普通最小二乘拟合，使用 HC3 协方差。发行变体在 Fedora Linux x86-64 上使用锁版 statsmodels worker。组合包条目默认停用。

## 部署与合同

在工作区外配置独立的只读运行时根目录。使用 CPython 3.14.5 按包内 `lib/backend-requirements.txt` 安装轮子闭包。运行 pip 时使用 `--require-hashes --only-binary=:all: --target /absolute/runtime`。条目的 `runtimeRoot` 指向该目录，`workspaceRoot` 指向可写 Session 工作区。调用前创建其 `runs/` 目录。注册、执行和授权由 DSH Session、Tools、本地 subprocess 和 sandbox-policy 提供。Linux bubblewrap 隔离 worker。启动探针核对版本并执行 HC3 控制样例。

传入 `model: ols_hc3`、`data` 文件引用、附证据引用的 `assumptions`、介于 0 和 1 之间的 `alpha`、`multiple_testing: holm_all_parameters` 和未占用的 `output_name`。文件引用包含工作区 `assets/` 下的相对路径 `ref` 及小写十六进制 `sha256`。入口拒绝符号链接、硬链接和只读 Session，拟合前对表格与两份收据取快照。

- `regression-data/1` 包含 `schema_id`、唯一观测 `ids`、数值响应 `y`、定宽预测矩阵 `X`、`features`、`response_name`、`response_unit`、`sampling_unit`、`observation_window`、`missing_policy: reject` 和 `encoding_receipt`。行顺序保持输入 ID 顺序。支持 3–2,000 行和 1–32 列预测变量，行数须大于拟合参数数目。每个特征记录 `name`、`unit`、`source_field`、`encoding: numeric_identity`、空 `levels` 和 null `reference_level`。
- `regression-encoding/1` 包含 `schema_id`、`status: completed`、与数据一致的 `features`、`response_field`，以及记录 `id`、`source`、`license` 和 `sha256` 的 `sources`。
- `regression-assumptions/1` 包含 `schema_id`、`status: completed`、`basis` 和 `declaration`。声明对应请求中的 `sampling`、`innovation`、`exogeneity` 和 `mean_specification`。推断要求独立横截面抽样、误差独立、声明外生性和预先指定线性均值。假设未知或不适用于推断时仍提供系数及拟合值，推断字段设为 null。重复或聚类抽样会被拒绝。

拟合摘要、系数、拟合 CSV、QC 和版本化收据一起发布到 `runs/<output_name>/`。收据绑定输入、后端、调用和输出哈希。独占发布保护已有结果。插件新增 GIS 包和服务依赖均为零。 数据表上限为 2 MiB，每份证据上限为 64 KiB。worker 禁网，同时执行一个调用，地址空间上限为 1 GiB，CPU 时间上限为 8 秒。调用墙钟预算默认 8 秒。若收到取消时发布已成功，返回 `OUTPUT_COMMITTED` 和收据引用。

## 模型体验

### OLS 拟合

#### 模型看到什么

结构化结果包括样本数、预测变量数、样本内 R²、推断资格，以及拟合和收据引用。系数和逐观测结果保留在文件中。

#### Token 影响

除数值和引用长度外，工具返回大小独立于样本数和预测变量数。

#### KV 缓存影响

工具无需额外缓存设置。摘要和文件引用进入常规 Session 历史。

## 已知限制与后续工作

该数值表对应一组已声明的横截面。分类特征、权重、SAR、SEM、MGWR 和直接读取几何超出本版范围。HC3 推断要求误差相互独立。QC 覆盖工程与数值检查，科学有效性仍未核验。工具报告样本内关联，样本外表现和因果推断超出范围。
