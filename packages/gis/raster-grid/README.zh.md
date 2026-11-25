---
description: 精确参考网格比较、裁切与有界 GDAL 重投影，输出复读收据。
kind: package-bundle
---

# @deepseek-ai/dsh-gis-raster-grid

[English](README.md) | 中文

## 概要

本原生可选 bundle 唯一拥有 `raster.prepare_pair` 与 `raster.warp_to_grid`。它比较网格，并调用系统 GDAL，按参考模板裁切、重投影、重采样及像元对齐。参考模板决定精确 CRS、尺寸和仿射变换。输出包含 GeoTIFF、QC 计数和哈希清单。网格对齐不能认证影像内容配准、辐射量或科学结论。

## 目录

- [使用本包](#使用本包)
- [了解实现](#了解实现)
- [模型体验](#模型体验)
- [已知限制与后续工作](#已知限制与后续工作)

## 使用本包

[bundle patch](cordis.patch.yml) 默认禁用；[profile 示例](examples/profile.json) 选择本包，管理员仍需配置并启用条目。依赖原生 tools 服务和 local subprocess provider。[运行时部署要求](RUNTIME.md) 说明系统 GDAL 例外、ABI 和许可责任。

所有配置均须显式给出：`python` 为部署解释器绝对路径，`trustedRoots` 为规范化绝对授权目录。正有限整数预算包括 `maxFileBytes`（单个输入或输出影像最多 536870912 字节）、`maxCells`（宽×高×波段最多 100000000）、`maxBands`（最多 32）、`maxTempBytes`（最多 4294967296）、`memoryBytes`（Worker 地址空间 268435456–4294967296）、`warpMemoryBytes`（1048576–268435456，且最多占 memoryBytes 四分之一）及 `timeoutMs`（最多 180000）。`gridTolerancePixels` 为 [0, 0.000001] 范围的参考像元比较容差；新输出与模板采用零容差复核。临时空间准入预留快照、覆盖掩膜、三份输出和元数据开销，并限制单文件写入。每个插件实例一次接受一个操作。

输入为 Session 相对 `.tif`、`.tiff` 或标准 ENVI `.dat`（需同名 `.hdr`）。读写范围必须同时属于 Session cwd 和可信根目录。拒绝绝对路径、URI/VSI、遍历、空或点路径分量、反斜线、NUL、管道符、符号链接及硬链接源。输出为已存在授权父目录下的新相对目录，即使原子发布时发生竞争也不覆盖现有目标。源文件保持不变。拒绝外部 mask/PAM 旁车，忽略其他外部旁车，拒绝内部显式 mask、alpha、调色板及 RGB。仅支持有 CRS 和 affine 的北向上标量栅格、统一的受支持类型和共同 NoData；缺失地理参考失败。

`raster.prepare_pair` 保留受限配对语义：`{ "reference": "reference.tif", "target": "target.tif", "output": "pair-001", "mode": "check", "resampling": "nearest", "dataKind": "continuous" }`。`check` 拒绝不同网格；`align` 只允许同 CRS，target 完整覆盖 reference 外边界，波段数、类型及 NoData 相容。已对齐输入只生成 QC/清单，不复制或重采样影像。容差按参考像元衡量 affine 差异，不代表位置精度。

`raster.warp_to_grid` 接受 `{ "reference": "template.tif", "input": "scene.tif", "output": "warp-001", "resampling": "bilinear", "dataKind": "continuous", "coverage": "require-full" }`。此独立 Tool 支持跨 CRS 重投影、裁切和分辨率或原点变化。`require-full` 要求覆盖每个模板像元中心；`allow-partial-nodata` 仅在源明确声明 NoData 时允许未覆盖区域，并将其初始化为该 NoData。几何覆盖与实际有效像元计数分别报告。类别仅 nearest，连续值显式选择 nearest 或 bilinear。保留源波段数、受支持类型、NoData、描述、单位、scale 及 offset。NoData 元数据不等于云或质量掩膜。

成功结果含输入 descriptor 与 SHA-256、可空 prepared descriptor、逐波段有效计数、几何覆盖、后端版本、精确网格、输出哈希、警告和 `qc.json`/`manifest.json` 路径。清单记录认证 Session 与 Tool call 身份。输入 descriptor 沿用 raster-io 字段语义，`raster.inspect` 仍只归 raster-io。输出复读解码全部行；descriptor 的单像元警告只描述元数据读取。renderer 将结构收据输出为 JSON 文本。

错误使用稳定前缀，如 `GRID_MISMATCH`、`CRS_MISMATCH_UNSUPPORTED`、`PARTIAL_COVERAGE_UNSUPPORTED`、`NODATA_REQUIRED`、`EXPLICIT_MASK_WARP_UNSUPPORTED`、`OUTPUT_EXISTS`、`CHANGED`、`CANCELLED`、`TIMEOUT` 和 `PUBLICATION_UNKNOWN`。错误不视为成功。取消与销毁等待进程真正退出。发布提交点附近被中断可能留下完整目录，同时 Tool 返回中断；重试前应核对清单与哈希，不覆盖或盲目重跑不确定操作。

## 了解实现

原生函数插件通过 effect 注册 ToolsService，并复用 local subprocess provider。Python 采用 Linux no-follow 文件描述符及私有快照，限制 GDAL driver，在打开数据集前禁止网络 socket。发布前重验源路径、身份和字节。Linux `renameat2(RENAME_NOREPLACE)` 在目标文件系统原子发布已验证目录，失败时移除未提交暂存。后端从共享 `@deepseek-ai/dsh-raster-runtime` 包解析运行时，因此本插件不依赖 raster-io 或其他 GIS 插件。

使用批准解释器运行宿主验收：`<python> packages/gis/raster-grid/tests/acceptance.py --host <任务输出>/host --output <任务输出>/gate`，路径必须属于任务。脚本执行 `<python> -m pytest`、记录实际运行时身份、选择性编译真实 peer 与声明、生产 tsdown 打包、核对后端哈希，在源包 self-reference 范围外经真实 Loader、原生 executor、Session 消费发行物。共享 runtime 作为独立包进入隔离依赖闭包。`--reuse-dependencies` 复用该独立 host 已装依赖。原始日志和 JSON 留在输出目录。解析像元 oracle 独立于生产 Warp；公开 GDAL fixture 的来源、许可与哈希位于 `tests/data/public`。

## 模型体验

两个精简 schema 显式提供配对和模板 Warp。结果返回有界收据，影像和清单路径供下游读取，不返回整景像元。工具发现影响 schema/prompt token，不改变模型历史或 KV-cache 策略。即使数值与网格 QC 成功，内容配准仍为 `UNVERIFIED`，辐射量为 `UNKNOWN`，有效掩膜科学状态为 `UNVERIFIED`。

## 已知限制与后续工作

目标为 Linux，Windows 为 UNVERIFIED。拒绝旋转、GCP/RPC/geolocation、显式 mask warp、调色板/RGB/alpha、混合类型或 NoData、复数/int64 及任意 GDAL 选项。要求本地文件系统原子 rename，未认证同 UID 恶意竞争或网络文件系统语义。不下载 datum grid，部署须提供所需 PROJ 资源。真实 DEM/业务独立评价、科学认证、PluginManager 安装或重启、HMR 尚未验证。部署方负责运行依赖许可、CVE 与再发行审批；本包不附带整套 GIS。
