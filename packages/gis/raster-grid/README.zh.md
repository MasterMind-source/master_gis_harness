---
description: "精确参考网格比较、裁切与有界 GDAL 重投影，输出复读收据。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-raster-grid

[English](README.md) | 中文

## 概述

本原生可选 bundle 拥有 `raster.clip_by_polygon`、`raster.prepare_pair` 与 `raster.warp_to_grid`。它比较网格，并调用系统 GDAL，按参考模板裁切、重投影、重采样及像元对齐。在模板操作中，参考模板决定精确 CRS、尺寸和仿射变换。输出包含 GeoTIFF、QC 计数和哈希清单。网格对齐不能认证影像内容配准、辐射量或科学结论。

## 目录

- [使用本包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

[bundle patch](cordis.patch.yml) 默认禁用；[profile 示例](examples/profile.json) 选择本包，管理员仍需配置并启用条目。依赖原生 tools 服务和 local subprocess provider。[运行时部署要求](RUNTIME.md) 说明系统 GDAL 例外、ABI 和许可责任。

所有配置均须显式给出：`python` 为部署解释器绝对路径，`trustedRoots` 为规范化绝对授权目录。正有限整数预算包括 `maxFileBytes`（单个输入或输出影像最多 536870912 字节）、`maxCells`（宽×高×波段最多 100000000）、`maxBands`（最多 32）、`maxTempBytes`（最多 4294967296）、`memoryBytes`（Worker 地址空间 268435456–4294967296）、`warpMemoryBytes`（1048576–268435456，且最多占 memoryBytes 四分之一）及 `timeoutMs`（最多 180000）。`gridTolerancePixels` 为 [0, 0.000001] 范围的参考像元比较容差；新输出与模板采用零容差复核。临时空间准入预留快照、覆盖掩膜、三份输出和元数据开销，并限制单文件写入。每个插件实例一次接受一个操作。

输入为 Session 相对 `.tif`、`.tiff` 或标准 ENVI `.dat`（需同名 `.hdr`）。读写范围必须同时属于 Session cwd 和可信根目录。拒绝绝对路径、URI/VSI、遍历、空或点路径分量、反斜线、NUL、管道符、符号链接及硬链接源。输出为已存在授权父目录下的新相对目录，即使原子发布时发生竞争也不覆盖现有目标。源文件保持不变。拒绝外部 mask/PAM 旁车，忽略其他外部旁车，拒绝 alpha、调色板及 RGB。配对和模板 Warp 要求北向上且无内部掩膜。所有操作均要求有 CRS 和 affine 的标量栅格、统一的受支持类型和共同 NoData；缺失地理参考失败。

`raster.clip_by_polygon` 接受 `{"input":"scene.tif","polygon":"area.gpkg","output":"clip","writeMask":true}`。单图层 GeoPackage 必须已关闭并完成写入，所有要素均为有效非空的同 CRS Polygon 或 MultiPolygon。按像元中心取各要素的并集，排除内环。默认保持完整源网格和全部波段。`cropToBounds: true` 才将外包范围向外取整到源像元边界并与源网格相交，不重采样。无覆盖像元中心时拒绝发布。

`image.tif` 保留源 NoData 和内部共享有效性掩膜语义。源无 NoData 时可指定 `sentinel`，须能用源类型精确表示且与任一波段的有效值均不冲突。两者均无时，输出用内部掩膜标记有效性，湖外填零并强制写入独立的 `mask.tif`。其他情况下仅在 `writeMask: true` 时写该文件。几何掩膜为 Byte，面内为 1（含缺测），面外与孔洞为 0。分别读取 `qc.coveredPixelCenters` 与 `qc.validPixelsPerBand` 获取几何和有效计数。

`raster.prepare_pair` 保留受限配对语义：`{ "reference": "reference.tif", "target": "target.tif", "output": "pair-001", "mode": "check", "resampling": "nearest", "dataKind": "continuous" }`。`check` 拒绝不同网格；`align` 只允许同 CRS，target 完整覆盖 reference 外边界，波段数、类型及 NoData 相容。已对齐输入只生成 QC/清单，不复制或重采样影像。容差按参考像元衡量 affine 差异，不代表位置精度。

`raster.warp_to_grid` 接受 `{ "reference": "template.tif", "input": "scene.tif", "output": "warp-001", "resampling": "bilinear", "dataKind": "continuous", "coverage": "require-full" }`。此独立 Tool 支持跨 CRS 重投影、裁切和分辨率或原点变化。`require-full` 要求覆盖每个模板像元中心；`allow-partial-nodata` 仅在源明确声明 NoData 时允许未覆盖区域，并将其初始化为该 NoData。几何覆盖与实际有效像元计数分别报告。类别仅 nearest，连续值显式选择 nearest 或 bilinear。保留源波段数、受支持类型、NoData、描述、单位、scale 及 offset。NoData 元数据不等于云或质量掩膜。

成功结果含输入 descriptor 与 SHA-256、可空 prepared descriptor、逐波段有效计数、几何覆盖、后端版本、精确网格、输出哈希、警告和 `qc.json`/`manifest.json` 路径。清单记录认证 Session 与 Tool call 身份。输入 descriptor 沿用 raster-io 字段语义，`raster.inspect` 仍只归 raster-io。输出复读解码全部行；descriptor 的单像元警告只描述元数据读取。renderer 将结构收据输出为 JSON 文本。

错误使用稳定前缀，如 `GRID_MISMATCH`、`CRS_MISMATCH_UNSUPPORTED`、`PARTIAL_COVERAGE_UNSUPPORTED`、`NODATA_REQUIRED`、`EXPLICIT_MASK_WARP_UNSUPPORTED`、`OUTPUT_EXISTS`、`CHANGED`、`CANCELLED`、`TIMEOUT` 和 `PUBLICATION_UNKNOWN`。错误不视为成功。取消与销毁等待进程真正退出。发布提交点附近被中断可能留下完整目录，同时 Tool 返回中断；重试前应核对清单与哈希，不覆盖或盲目重跑不确定操作。


栅格参数 `input`、`target` 和 `reference` 接受相对栅格路径、完整的 `gis_format_decode` 结果，或带 `artifact_kind: "geotiff"` 以及 `path` 和 `sha256`（也可放在唯一的 `files[0]` 中）的引用。发布解码栅格时使用 `.tif` 或 `.tiff` 扩展名。工作进程以源快照核对摘要，并在 `decodedSources` 记录已验证的引用和输入附带的源数据说明（`source_metadata`）。产物类型错误或摘要不匹配时，操作失败。

可选的 `memoryTierGiB` 在 `memoryBytes` 范围内为沙盒选择 1、2 或 4 GiB 内存档位。可选的 `stagingBytes` 独立于应用限额设置沙盒暂存空间配额。

<a id="understand-the-implementation"></a>

## 了解实现

原生函数插件通过 effect 注册 ToolsService，并复用 local subprocess provider。Python 采用 Linux no-follow 文件描述符及私有快照，限制 GDAL driver，在打开数据集前禁止网络 socket。发布前重验源路径、身份和字节。Linux `renameat2(RENAME_NOREPLACE)` 在目标文件系统原子发布已验证目录，失败时移除未提交暂存。后端从共享 `@deepseek-ai/dsh-raster-runtime` 包解析运行时，因此本插件不依赖 raster-io 或其他 GIS 插件。

GeoTIFF 输出可以通过独立于 GDAL Warp 的解析像元值核查。`tests/data/public` 记录公开 GDAL 样本的来源、许可和摘要。


<a id="dev-note"></a>
## 开发备注

无。

## 工作流执行

栅格网格工作进程申请一个 CPU 线程。package.json 中的工作流声明区分配对收据与网格重采样或多边形裁剪产生的栅格。

<a id="model-experience"></a>
## 模型体验

### 栅格准备与多边形裁剪

#### What the model sees

`raster.prepare_pair`、`raster.warp_to_grid` 与 `raster.clip_by_polygon` 返回带路径、哈希和计数的 JSON 收据。几何覆盖不认证内容配准、辐射量或科学有效性。

#### Token effect

工具定义占用固定 token，收据长度随波段和元数据变化，不含逐像元值。

#### KV Cache effect

挂载期间 schema 稳定。各次调用的收据进入历史，不改变缓存策略。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作


- 目标为 Linux，Windows 为 UNVERIFIED。配对和模板 Warp 拒绝旋转。各工具拒绝 GCP/RPC/geolocation、显式 mask warp、调色板/RGB/alpha、混合类型或 NoData、复数/int64 及任意 GDAL 选项。要求本地文件系统原子 rename，未认证同 UID 恶意竞争或网络文件系统语义。不下载 datum grid，部署须提供所需 PROJ 资源。真实 DEM/业务独立评价、科学认证、PluginManager 安装或重启、HMR 尚未验证。部署方负责运行依赖许可、CVE 与再发行审批；本包不附带整套 GIS。
