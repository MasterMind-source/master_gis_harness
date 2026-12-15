---
description: "面向探索性栅格分析的有界 GeoTIFF 分级与连通区域标记。"
kind: "package-reference"
---

# @deepseek-ai/dsh-gis-raster-classification

English | [中文](README.md)

## Summary

本包为单个获准 GeoTIFF 波段提供 `raster.classify_regions`。区间模式使用显式有限边界和正整数输出码；区域模式由 GDAL 标记相同像元值的 4/8 连通分量。每次成功调用都会写入新的 GeoTIFF，并返回输入/输出哈希、像元计数、格网元数据和读回 QC。结果标记为 `EXPLORATORY_ONLY`，不赋予科学或地物含义。

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

通过 Cordis row 挂载函数插件，并提供绝对 Python 解释器和明确授权的规范根目录。解释器必须能导入兼容 GDAL 3.11 的 `osgeo` 绑定和 NumPy。本包不安装或再分发这些组件。

`maxCells` 限制连通区域模式的像元数，上限为 262,144。区间模式默认沿用该值，也可单独设置 `maxIntervalCells`，上限为 8,000,000。`maxRegions` 最多允许 10,000 个区域。回执上限为 512 KiB。单个输入或输出文件的 `maxFileBytes` 上限为 256 MiB，`maxTempBytes` 上限为 512 MiB。快照、中间文件和待发布结果必须同时满足[运行时预算](RUNTIME.md#budgets-and-semantics)。出现 `RESOURCE_LIMIT` 时请缩小输入范围或减少区域数量。

区间模式使用 `[breaks[i], breaks[i+1])`，最后一个区间包含上边界。范围外值、源 NoData、无效 mask 像元和非有限值会成为输出 NoData `0`。`breaks` 必须有限且严格递增；`classes` 必须为每个区间提供唯一正 Byte 或 UInt16 编码。区域模式要求区间数组为空，并要求 `connectivity` 为 `4` 或 `8`；它标记相同有效值像元，不合并小区域。

输出必须是已存在父目录中的新工作区相对 `.tif` 或 `.tiff` 文件。绝对路径、URI 样式值、点路径分量、符号链接、硬链接、外部 sidecar、输入/输出别名和已有输出都会被拒绝。Worker 使用固定 GDAL 操作、有界窗口、清理后的环境、Worker 进程网络系统调用过滤、取消处理和原子不覆盖发布。

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

TypeScript 插件负责唯一 Tool 注册和生命周期。私有 Python Worker 通过禁止跟随链接的目录描述符快照输入，使用 GDAL Raster Reclassify 进行区间映射，使用 GDAL Polygonize/Rasterize 生成区域标记，然后在发布前重新打开暂存结果进行格网、mask、值域、计数、哈希和输入稳定性 QC。收到 `CANCELLED`、`TIMEOUT` 或 `TERMINATION_UNKNOWN` 后，请先检查目标文件再重试。

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- `packages/gis/raster-classification/src/index.ts` 定义 Tool 合同和宿主配置。
- `packages/gis/raster-classification/src/backend.py` 定义固定 GDAL 适配和发布检查。
- `packages/gis/raster-classification/tests/test_backend.py` 提供独立标量和连通性 oracle。

<a id="model-experience"></a>
## Model Experience

### Raster classification

#### What the model sees

模型可使用 `raster.classify_regions` 的两种模式。结果提供新的输出路径、哈希、计数、格网元数据、区域计数、QC 和探索性限制。Tool 不接受表达式、任意 GDAL 参数、自动分界、小区域合并规则、URL 或科学标签。

#### Token effect

工具定义占用固定数量的 token。回执随类别数和区域数增长，不含逐像元数组。

#### KV Cache effect

切换模式沿用同一工具定义。各次调用的参数和回执会改变后续上下文。

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

目前只支持声明 CRS 的正北向、无旋转 GeoTIFF 格网。外部 mask 和 sidecar 需要显式导入。由于阈值作用于存储像元值，带 scale 或 offset 的元数据会被拒绝。本包不实现 Jenks、任意重分类表达式、Warp、语义区域合并、科学验证或 Windows 运行时。完整第三方许可闭包和部署兼容性由管理员负责。

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

`cordis.patch.yml` 默认禁用本包；启用它需要显式 profile 组合和宿主配置。

</details>
