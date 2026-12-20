---
description: "提供栅格处理共用的 Python 和 GDAL 运行资源。"
kind: package-reference
---

# @deepseek-ai/dsh-raster-runtime

[English](README.md) | 中文

## 概述

提供栅格处理共用的 Python 和 GDAL 运行资源。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

这个内部资源包提供 Python/GDAL 栅格描述、快照、网格比较和独占写入功能，不注册 Cordis 入口、工具或服务。

`gis-raster-io`、`gis-raster-grid` 和 `gis-raster-algebra` 通过[沙箱执行器](../sandbox-runner/README.zh.md)加载此 Python 资源。执行器核验操作模块和输入，只读检查整组结果并负责发布。可选的 Fedora 许可证清单通过 Python 绑定读取 RPM 数据库。

解析 `@deepseek-ai/dsh-raster-runtime/runtime.py` 即可加载共用 Python 函数。调用方负责打开和关闭 GDAL 数据集。`iter_raster_windows` 按行优先顺序产出 `(window, arrays)`，每个所选波段对应一个二维 NumPy 数组，波段从 1 开始编号。窗口采用 `(x, y, width, height)`，在栅格边缘裁切。用 `raster_metadata` 获取所选波段的 NoData 值，用 `read_raster_window` 单独读取一个窗口。基于数组的解码器可以按每像素字节数估算调用 `iter_windows`。

将数据窗口及其声明的 NoData、可选的闭区间和整型 QA 窗口传给 `build_valid_mask`。`QARule` 先排除原始值中指定比特已置位的像素，再应用可选位掩码，按可选的`（最低有效位偏移，位宽）`提取字段，最后用保留值匹配结果。`apply_valid_mask` 返回掩膜视图或以 NoData 值填充的副本。

`write_geotiff` 接收 `RasterMetadata`，通过窗口回调为每个输出波段获取一个数组。写入器以 `BIGTIFF=IF_SAFER` 暂存分块、无损压缩的 GeoTIFF，核验内部元数据与像素样本后，原子发布到本地可信 Linux 目录中的新路径。目标已存在时返回 `OUTPUT_EXISTS`。发布前失败会清理暂存文件。`verify_geotiff` 还支持核对调用方指定的样本，并对指定窗口计算 GDAL 校验和。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

`@deepseek-ai/dsh-raster-runtime` 向宿主提供功能。调用方决定模型可见的内容。

#### 令牌影响

只有调用方加入请求的内容占用令牌。

#### KV 缓存影响

缓存复用取决于调用方的请求前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 内部资源包不能独立挂载为工具。
- 数据集读取和 GeoTIFF 读写依赖 Python `osgeo.gdal` 绑定。基于数组的解码器可以直接使用 `iter_windows` 和 NumPy 掩膜函数。
- 窗口预算限制 NumPy 数据体积，并单独检查原生解码块大小。GDAL 缓存、编解码暂存内存和调用方保留的数组计入外层进程预算。
- GeoTIFF 的所有输出波段共用一种存储类型和一项 NoData 声明。浮点 NoData 以波段精度存储。
