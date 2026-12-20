---
description: "在实测点采样 GeoTIFF，并统计波段、掩膜和多边形覆盖范围。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-raster-statistics

[English](README.md) | 中文

## 概述

对实测点采样本地 GeoTIFF 波段，或按全图、掩膜和多边形统计存储的像元值。调用成功后，工具写入含输入哈希的新 JSON 文件，返回路径、字节数和 SHA-256。逐点记录仅保存在文件中。工具应用声明的 NoData 和 GDAL 掩膜，排除非有限值。

## 目录

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

## Use this package

在部署配置中启用默认禁用的 `gis-raster-statistics` 条目。配置 Linux 下的 `python` 绝对路径、规范化的 `trustedRoots` 和全部[资源限制](src/index.ts)。运行环境需要 GDAL、PROJ、GEOS、NumPy 和 libseccomp。Session 须有工作区写权限。输入文件须自包含，输出须使用已有目录下全新的 ASCII 相对路径，扩展名为 `.json`。

调用 `raster.sample_points` 时指定从 1 开始的波段号 `bands`、`raster`、表路径 `table`、`datasetRole`、`encoding`（UTF-8 或 GB18030）、地理坐标系 `tableEpsg`，并将 `axisOrder` 设为 `lon_lat`。将 `columns.id`、`longitude` 和 `latitude` 映射到去掉首尾空白的实际列名，包括 `Lan` 等拼写。`columns.measured` 和 `measuredUnit` 须同时提供或同时省略。CSV 用逗号分隔。TXT 表头含制表符时按制表符分隔，否则按空白分隔。仅 TXT 表头丢弃空列名。每行一条记录，空行计入物理行号。

`raster-samples/1` 文件将表和栅格的哈希与有序的 `records` 绑定。按 `(dataset_role, original_id)` 联合关联。每条记录保留 `source_row`（表头为第 1 行）、`measured_value` 和 `measured_unit`（省略时均为 null）、经纬度、转换后的 x 和 y，以及从 0 开始的行列号。逆仿射变换按 `[col,col+1) × [row,row+1)` 确定像元。所有重复 ID 均标记 `duplicate_id`。每个波段报告 `OK`、`NODATA`、`OUT_OF_BOUNDS` 或 `PARSE_FAILURE`，失败时取值为 null。拟合前排除有歧义和失败的记录。

`raster.band_statistics` 统计数量、总和、均值和范围。可选的单波段 `mask` 选择相同格网上有效且非零的像元中心，未选中像元计为无效。可选的 `distribution` 返回中位数、按指定概率和 `method: linear` 插值得到的分位数，以及标准差。总体标准差的 `ddof` 为 0，样本标准差为 1。无法估计时返回 null。递增的 `breaks` 同时划分直方图和以平方米计的分级面积，包含两端区间，等于阈值时归入较高一档。掩膜和分布统计要求正北向米制投影格网。

`raster.zonal_statistics` 对正北向栅格与同一米制投影坐标系下的有效二维 GeoPackage 多边形精确求交。分区 ID 须为唯一的文本或整数。计数包含覆盖率大于零的有效像元。总和和均值按覆盖比例加权。面积单位为平方米。

## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

工作进程通过 OSR 离线转换坐标，并读取私有快照。波段统计按有界窗口读取。精确分位数每次将一个波段的有效像元写入沙箱临时磁盘，每像元占 8 字节，再用固定大小的缓冲区选择排名。工作进程会在切换波段或发布前删除临时文件。临时磁盘空间不足时返回 `RESOURCE_LIMIT`。仅分区统计执行多边形求交。工作进程在独占发布前检查输入文件身份，宿主复核输出摘要。中断后先检查目标路径，再选用新文件名。

</details>

## Further Exploration

参阅[模型可见参数](tests/model-schema.snapshot.json)和[工作进程](src/backend.py)。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>Working context for maintainers — click to expand</summary>

地址空间预算在原生库冷启动占用的基础上累加。

</details>

## 工作流执行

统计工作进程申请一个 CPU 线程，GDAL 缓存最多 16 MiB。工作流输出端口描述统计报告和采样报告。

<a id="model-experience"></a>
## 模型体验

### Raster statistics and sampling

#### What the model sees

模型接收波段或分区摘要。`raster.sample_points` 返回文件引用、执行元数据和计数，包括重复行、解析失败、越界点和各波段的 NoData 数量。

#### Token effect

三个工具的定义占用固定数量的词元。波段和分区结果随分组和分级数量增加。点采样回执省略逐点观测值。

#### KV Cache effect

输入变化时工具定义保持稳定。参数或报告哈希变化时，从该次调用起会话内容发生变化。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 结果标记为 `EXPLORATORY_ONLY`。工具读取存储值，不做定标或重采样。其他格式转换和派生波段计算须单独完成。完整作业不得超过 64 KiB。若 JSON 输出超过 `maxOutputBytes`，请拆分大表。
