---
description: "使用 GDAL 和 OGR 检查、转换、重投影及裁剪本地数据，并生成地形栅格和等高线。"
kind: package-reference
---

# GIS GDAL/OGR Provider 适配器

[English](README.md) | 中文

## 概述

使用 GDAL 和 OGR 检查、转换、重投影及裁剪本地数据，并生成地形栅格和等高线。

## 目录

- [用法](#usage)
- [选择配方](#choose-a-recipe)
- [排查调用错误](#troubleshoot-a-call)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

导入带坐标的 CSV 前先检查 `gis_io_convert.batch` 是否可用。表格组合操作要求 UTF-8 编码和已确认的 EPSG:4326 坐标。不可用时，请用户提供准备好的空间 GeoPackage。

`gis_ext_gdal_ogr.run` 支持以下旧版调用，包括栅格信息读取、GeoTIFF 转换、显式 EPSG 与重采样的栅格 Warp，以及将指定矢量图层写入新的 GeoPackage。

- `gdal.info.raster` 读取本地栅格描述。只需传入 `algorithm_id` 和 `input`。即使显式指定配方，也要省略 `format` 和 `output`。
- `gdal.translate.raster` 写入新的 GeoTIFF，可选取波段。
- `gdal.warp.raster` 按指定的 EPSG 目标和重采样方式写入新 GeoTIFF。
- `ogr.translate.vector` 将指定的本地矢量图层复制到新 GeoPackage。

适配器使用 Linux 工作进程中的 GDAL。`python` 使用 Linux 绝对路径，`workspaceRoot` 使用宿主规范目录，在 Windows 上包含盘符。它拒绝任意 argv、SQL、表达式、URL/VSI 路径、任意驱动名和覆盖已有成果。成果发布前会重新打开并计算哈希。收据保留工作区相对文件路径，将坐标参考系名称中的绝对路径替换为 `[redacted]`。科学验证状态保持 `UNVERIFIED`。

<a id="choose-a-recipe"></a>
## 选择配方

内置配方还提供 `gdal.dem.slope`、`gdal.dem.hillshade`、`gdal.clip.raster`、`gdal.cutline.raster`、`gdal.contour.vector`、`ogr.reproject.vector` 和 `ogr.clip.vector`。用 `algorithm_id` 选择操作，用 `params` 提交有界选项，并指定新输出路径。配方调用以单文件 GeoTIFF 或 GeoPackage 为输入。栅格掩膜裁剪另需通过 `cutline` 和 `cutlineLayer` 指定本地 GeoPackage 中的面图层。

参数名称、范围和默认值见[配方定义](src/recipes.json)。内置配方省略 `assetSnapshotDigest` 时使用随包分发的配方集；显式提供时必须匹配该配方集。

使用已安装的 [Recipe 包](../asset-registry/README.zh.md)时，将 `assetRegistryRoot` 设为规范注册表路径。在 `recipePack` 中填写包 ID，在 `recipe` 中填写配方清单文件名去掉扩展名后的部分，并传入精确的 `assetSnapshotDigest`。配方包可收窄已批准操作的内置参数范围并设置默认值。宿主与工作进程在执行前核验同一快照，收据记录所选算法和摘要。

<a id="troubleshoot-a-call"></a>
## 排查调用错误

宿主丢弃工作进程的原始消息，根据已识别的错误码提供提示。收到 `PATH_DENIED` 时，检查工作区权限和输入输出路径。路径示例均相对于当前会话的工作区。

- **路径。** 使用已存在的输入文件，如 `data/input.gpkg`。写入时，在已存在的目录中选择未占用的输出路径，如 `out/result.tif`。
- **格式。** 使用操作所需的数据集类型。配方输入使用单文件 GeoTIFF（`.tif` 或 `.tiff`）或 GeoPackage（`.gpkg`）。写入时使用操作指定的格式，并为配方输出选择匹配的扩展名。准备 GeoJSON 及可选的属性 CSV 时，使用 [schema-clean](../schema-clean/README.zh.md)。先运行 `dataset.schema_validate`，再用 `dataset.attributes.clean` 写入新的 GeoPackage。通过 `join` 附加 CSV 属性。
- **图层。** 将 `layer` 设为已有矢量图层的确切名称。使用掩膜裁剪栅格时，将 `cutlineLayer` 设为 `data/mask.gpkg` 等文件中有已声明 CRS 的非空面图层。
- **参数。** 按照配方定义的名称、类型和范围传参。设置裁剪边界时，确保 `west` 小于 `east`，且 `south` 小于 `north`。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `gis_ext_gdal_ogr.run` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 可用性取决于当前配置及其工作区权限。
