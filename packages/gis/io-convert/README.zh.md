---
description: "通过 GDAL 转换有界矢量和栅格数据，或使用已批准的离线 codec 解码 GIS 格式并原子发布成果。"
kind: package-reference
---

# @deepseek-ai/dsh-gis-io-convert

[English](README.md) | 中文

## 概述

使用六个固定 GDAL profile 转换受支持的矢量和栅格数据集。完整读回检查通过后才排他发布新目录与收据。不支持或无法保真的内容将被拒绝。运行时清单与公开数据测试支撑开发审查；生产分发与科学有效性仍未验证。

使用明确的科学数据选择器和已批准的离线 codec 解码 GIS 数据集。固定 codec 快照可以复用同一版本。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步阅读](#further-exploration)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

CSV 必须使用 UTF-8 编码。工作进程先配置 BLAS 再加载 GDAL，导入和回读时都核验运行清单。GeoPackage 图层名为 `clean`。导入前确认 EPSG:4326，省略 `crs` 和 `layer`。Web 部署需要获批的运行清单。策略禁止转换时保留原件，并请求已准备好的空间 GeoPackage。

快速入图时只传 `composite`。在 `inputs` 中给出单个 CSV、XLS 或 XLSX 路径，在 `output` 中指定新的 `.gpkg` 或 `.geojson`，在 `options` 中用 `longitude` 和 `latitude` 或 `wkt` 指定列名。仅支持单表和 WGS84 坐标。执行器去除字段两端空白、删除重复行，拒绝混合几何类型及非法坐标。卡片显示读回的 EPSG 编号及计数。

在 `dsh` 组合中将插件挂载到既有原生 tools 和本地 subprocess 服务旁。

### 何时选择

适用于要求明确源文件/输出身份并严格拒绝不支持状态的有界转换。重投影、修复、更丰富元数据或科学解释应使用独立 GIS 工作流。

### 最小配置

```yaml
- name: "@deepseek-ai/dsh-gis-io-convert"
  config:
    python: /absolute/runtime/venv/bin/python
    workspaceRoot: /absolute/workspaces
    runtimeManifest: /absolute/deployment/runtime-manifest.json
    maxFileBytes: 268435456
    maxBatchBytes: 268435456
    maxFeatures: 10000
    maxCells: 64000000
    maxOutputBytes: 268435456
    timeoutMs: 30000
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `python` | 必填 | 包含锁定 GDAL 3.11.5 Python 绑定的绝对解释器路径。 |
| `workspaceRoot` | 必填 | 认证 Session 工作目录允许的绝对根路径。 |
| `runtimeManifest` | 必填 | 实测部署清单绝对路径；组件/驱动漂移将被拒绝。 |
| `maxFileBytes` | 必填 | 每个源文件最多 268435456 字节。 |
| `maxBatchBytes` | 必填 | 源文件加输出总量最多 536870912 字节。 |
| `maxFeatures` | 必填 | 每项矢量最多 10000 个要素。 |
| `maxCells` | 必填 | 每项栅格全部波段合计最多 64000000 个样本。 |
| `maxOutputBytes` | 必填 | 输出预留/上限最多 536870912 字节。 |
| `timeoutMs` | 必填 | 正整数期限，最多 180000 毫秒。 |

各字段均显式配置，部署可降低上限。暂存检查预留 `maxBatchBytes + maxOutputBytes` 可用字节。Session cwd 必须位于 `workspaceRoot` 内，路径组件不得为符号链接。此根目录约束和 GDAL 设置不是 OS 沙箱；部署方必须隔离不可信文件并限制进程账号权限。

### 运行时部署

本包包含原生插件和两个 Python 源模块，不包含 Python、NumPy、GDAL、PROJ、GEOS 或其动态依赖。已测装配使用 Fedora 43 x86_64 系统 RPM 库和独立的 Python 环境。其系统前提是不可拆分的部署依赖，并非已随包内容。仅有 Python 路径或版本不能证明运行时就绪。

使用配置的解释器以 `-I -B` 模式执行 `lib/runtime.py --output /absolute/deployment/runtime-manifest.json`。清单测量和转换进程使用同一组 GDAL 驱动。系统 FlexiBLAS 提供 Netlib 时，两者均使用该后端。Linux 清单依赖 `/proc/self/maps`、`/usr/bin/rpm` 和 `/usr/share/proj`。记录解释器/ELF/osgeo 哈希、已加载 NumPy 扩展身份、实际驱动能力、OS/ABI 版本、PROJ 资源哈希、RPM NEVRA/源 RPM/许可证声明和许可文本哈希。实测许可文本复制至同级 `<manifest-stem>-licenses` 目录。执行 `lib/runtime.py --verify /absolute/deployment/runtime-manifest.json` 验证；每次原生调用都会在转换前重验身份。

将运行时清单、复制的许可文本、确切的系统软件包清单和依赖锁文件随部署保留。使用相同的兼容软件包和路径重新组装环境，并在更新后再次核验。清单声明 `licenseReview: UNVERIFIED` 和 `distributionReady: false`。生产分发须获再分发批准，并履行源码和许可声明义务，完成组织审查。

### 支持的转换

| Profile | 源文件 | 输出 |
|---|---|---|
| `vector_geojson_to_gpkg` | `.geojson` | `.gpkg` |
| `vector_gpkg_to_geojson` | `.gpkg` | `.geojson` |
| `raster_envi_to_gtiff` | `.dat` 及同名 `.hdr` | `.tif` |
| `raster_gtiff_to_envi` | `.tif` | `.dat` 及 `.hdr` |
| `raster_envi_remote_to_gtiff` | 标准 ENVI `.dat` 和 `.hdr` | 原始 DN `.tif` 和 `.envi.json` |
| `vector_shp_to_gpkg` | `.shp`、`.shx`、`.dbf`、`.prj` 和可选 `.cpg` | `.gpkg` |

遥感导入保留网格、DN、NoData 和掩膜，不设置 GDAL 缩放和偏移。UTF-8 头文件最多 1 MiB。`envi-metadata/1` 伴随清单记录头文件 SHA-256、描述、波段名、反射率缩放因子、波长、单位、FWHM 和 BBL，并以 `fieldsOutsideGeoTiff` 列出在 GeoTIFF 外保存的字段。缺失光谱值写为 null。收据以大小和 SHA-256 绑定两份成果。光谱解释需读取该清单。

Shapefile 导入要求 `layer` 与 ASCII 文件主名完全一致，CRS 必须是有效投影或地理坐标系，实际二维几何类型须一致。导入保留 FID、要素几何、字段名和标量值。DBF 宽度、小数格式和更新日期属于源文件的物理属性。无编码标记的 DBF 文本仅接受 ASCII，LDID 87 使用 ISO-8859-1。CPG 可声明 UTF-8、GBK、GB18030、CP1252 或 ISO-8859-1。同名未知文件、无效编码或记录不一致均中止整批导入。

所有源数据及输出数据的合计字节数含伴随文件，须同时满足 `maxBatchBytes` 和 `maxOutputBytes`，暂存盘可用空间须覆盖两项预算之和。每景按宽 × 高 × 波段数计量。遥感导入使用最多 1 MiB 的窗口、32 MiB GDAL 缓存和单个 GDAL 线程。本包无独立 `RLIMIT_AS`，提高部署预算前须整景实测内存峰值。

调用 `gis_io_convert.batch`，提供 1–32 项，每项包含唯一 `id`、`profile`、工作区相对 `input`、唯一 `outputStem`，且仅矢量项提供精确 `layer`。另需提供新的工作区相对 `outputDir`、`lossPolicy: reject`、`failurePolicy: atomic_batch`。父目录须已存在。不提供任意驱动、命令选项、CRS 赋值或重投影。

四个严格转换配置使用以下共同子集。矢量转换要求单个非空层、显式 WGS84 经度/纬度 CRS、有效二维几何和保留 FID 的安全标量属性。拒绝 GeoJSON 外来成员、重复键、强制转换、缺失属性及不支持的字段/容器声明。栅格要求有限北向上变换、1–32 波段及 Byte/UInt16/Int16/Float32 共同样本/NoData。NaN 样本逐字节检查；拒绝非有限 NoData。拒绝无法表示的元数据、自定义 ENVI 数据集描述、自定义掩码、概览、调色板、不支持的伴随文件和活动数据库日志。仅接受经 SQLite 验证的 RTree 虚表及其三个 shadow 表；拒绝伪装为索引的附属业务表。单波段/多波段灰度驱动可能在 Undefined 与 Gray 间归一化；收据逐波段记录源/输出 `colorInterpretation`，通过 `color_interpretation` 检查并仅在实际变化时声明 `grayscale_interpretation_normalization`。样本、掩码及 NoData 不受此显示解释归一化影响。

### 解码格式

调用 `gis_format_decode` 时提供相对于 Session 工作区的 `input_path`。如果无法从已识别的后缀或 codec 选择确定格式，请提供 `netcdf`、`hdf5`、`zarr`、`cog` 或 `geoparquet` 等 `format` 标签。

| 字段 | 选择方式 |
|---|---|
| `variable` | 精确的变量名，必要时包含所在组。 |
| `time_slice` | 从零开始的索引、CF 日历日期、带时区的 ISO 时间戳，或端点类型一致的闭区间 `{ start, end }`。没有时间轴时可用 `none`。 |
| `level` | 源单位下的精确坐标、从零开始的 `{ index }`，或在没有对应轴时使用 `none`。 |
| `crs` | CRS 权威编码，例如 `EPSG:4326`。默认沿用源 CRS。源数据缺少 CRS 时使用指定值。 |
| `qa_mask` | 对齐的整数 `variable` 和可选的零基 `band`。可直接匹配 `accepted_values`，或应用 `reject_bits`、`bit_mask`、`bit_range: [offset, width]` 和 `keep_values`。`nodata` 和闭区间 `valid_range` 覆盖 QA 有效值元数据。 |
| `target_grid` | 在输出 CRS 中指定 `bounds: [xmin, ymin, xmax, ymax]`、`width` 和 `height`。默认 `native`。栅格重投影需要指定目标网格并采用最近邻采样。 |

内置 `netcdf`、`hdf5`、`zarr`、`cog` 和 `geoparquet` 解码器仅在固定的本地 `gis-oci-sci:v9` OCI 镜像内离线运行。多维输入中的唯一变量和单值轴可自动确定。存在多个变量、时次或层级时须提供相应选择器。`AMBIGUOUS_FORMAT_REQUEST` 返回数量有限的变量名、维度或坐标候选。时间范围包含两端，以日期为终点时包含当天全天。显式调用多维 codec 时，仍需提供 `qa_mask` 以外的五个选择器。

`max_decompressed_bytes` 默认 64 MiB，上限 512 MiB。`max_chunks` 默认 4,096，上限 65,536。Zarr 检查统计整个存储的逻辑块数和按块补齐后的解压字节数，包含稀疏块。单块解压上限为 16 MiB，压缩比上限为 256:1。Zarr 目录须使用普通本地文件和合法的块键。内置解码支持未分片的 v2/v3 数值数组，块可为原始数据或使用 gzip、zlib、Blosc、Zstd 压缩。codec 解码时应用请求中的两项限额。

NetCDF、HDF5 和 Zarr 解码器在根据像元中心推导网格或投影点坐标前，将 X、Y 坐标换算为源 CRS 的轴单位。投影坐标支持千米、米、厘米、毫米、国际英尺和美国测量英尺，地理坐标支持度和弧度。未声明单位时沿用源 CRS 单位。未知单位或与 CRS 不兼容的单位会触发 `UNSUPPORTED_SCIENTIFIC_LAYOUT`。显式 GDAL 仿射变换已使用源 CRS 单位。

内置解码在 `value` 返回 `ScientificDecodedArtifact`，并在 `files[0]` 返回已验证的数据文件及其 `path`、`size_bytes` 和 `sha256`。规则网格切片的 `artifact_kind` 为 `geotiff`，包含 `shape: [band, height, width]`、`band_count`、CRS、GDAL 顺序的 `geotransform`、边界和 NoData。时间范围按源索引顺序形成波段。点或表切片返回 `geoparquet` 或 `parquet`，形状为 `[rows]`，`band_count` 为 0。点表含 WKB 几何列和 CRS 元数据。`value.source_metadata` 记录源路径、变量、维度、时间索引与坐标、CF 日历、层级、源 CRS 和 QA 规则。用 `output_path` 指定带扩展名的文件名。`output_dir` 同时发布数据文件和包含 `value` 的 `result.json`。NetCDF、HDF5 和 Zarr 使用文件名 `decoded`。

COG 解码检查 TIFF 瓦片、图像 IFD 偏移和概览顺序。源文件有多个波段时，用 `variable` 指定波段描述或从 1 开始的编号，也可通过 `bands` 按需排序并选择多个波段。有概览时，用 `overview: "base"` 选择原始分辨率，或提供从 0 开始的概览索引。可选的 QA 波段使用所选概览的网格。`qa_mask.nodata` 会替换 QA 波段原有的 NoData 标记及其派生的 GDAL 掩膜。独立掩膜仍然生效。最近邻重投影需要 `target_grid`。`output_dir` 下的瓦片化输出名为 `decoded.tif`，`value.source_metadata` 记录源 COG 布局和选择器。

GeoParquet 解码读取 `.parquet` 和 `.geoparquet` 文件的 `geo` 元数据。存在多个几何列时，用 `variable` 选择其中一列。`columns` 选择属性列，`bbox` 在源 CRS 中按相交关系筛选，`crs` 设置输出 CRS 或声明未知的源 CRS。默认 GeoParquet 输出名为 `decoded.parquet`。`output_format` 也接受 `geopackage` 或 `geojson`，并返回相应的产物类型和文件扩展名。GeoJSON 使用 WGS 84 经纬度。

在宿主环境中设置 `GIS_SCIENTIFIC_MEMORY_TIER_GIB=6`，可为内置科学解码启用 6 GiB 档位。可信调用方也可以直接向内置解码器传入 `memoryTierGiB`。解码器将所选档位传给沙箱。6 GiB 档要求在 `L1_OCI` 下使用 `sci` 镜像，并由[沙箱运行器](../sandbox-runner/README.zh.md#usage)全额授权。容量不足时，调用在工作进程启动前失败。

为 `extensions.storeRoot` 和 `extensions.publicKeyPath` 配置绝对路径。未配置的字段分别使用 `GIS_EXTENSION_STORE_ROOT` 和 `GIS_EXTENSION_PUBLIC_KEY_PATH`。将固定的 Ed25519 公钥存放在扩展存储目录之外。调用读取当前 `active.json`，传入冻结的 `snapshot_id` 时则直接读取对应快照。可使用 `expected_manifest_sha256` 固定已签名清单的 SHA-256。工具在执行前验证签名和载荷哈希。

如需用已批准的 codec 覆盖科学格式的内置解码，请显式选择。使用 `codec_extension_id`（别名 `extension_id`）或已签名的精确 `capability_tag` 选择 codec。按标签查找时默认使用格式标签。多个匹配会返回 `AMBIGUOUS_CODEC`，并要求提供 ID 或快照。如果没有显式格式或已识别的后缀，可使用能力标签作为格式。如果只提供 codec ID 或快照，且 codec 只有一个能力标签，则可用该标签作为格式。依照已签名的 schema，在 `params`（别名 `codec_params`）中传入 codec 参数。参数不符合约定时，`INVALID_CODEC_PARAMS` 会在 codec 执行前列出有限数量的必填字段及其声明的基本类型。

使用 `output_dir` 发布产物和 `result.json`，或使用 `output_path` 发布单个产物。父目录必须已存在。发布为原子操作，且保留已有目标。省略两个字段时，工具返回解码值和产物摘要。codec 结果还包含格式、扩展 ID、快照 ID、清单 SHA-256、镜像配置和沙箱回读证据。

-----


<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

原生执行器提供认证 Session、调用 ID 和取消信号。既有本地 subprocess 服务启动固定隔离 Python worker，使用私有 HOME/临时/缓存目录，禁用 GDAL 插件/VRT 和 PROJ 网络。发布前完成基于文件描述符的源快照与源重验。GDAL/OGR 执行转换；独立全量要素/WKB/属性或样本/掩码读回和语义 CRS 比较控制发布。物理序列化可不同。收据还校验计数/哈希/路径、profile 与元数据种类、空损失、QC 项及本次请求/Session/调用/运行时身份。Linux `renameat2(RENAME_NOREPLACE)` 不覆盖地发布完整新目录。中断或进程/发布结果未知时，重试前必须检查 `outputDir/receipt.json`。

| 源文件 | 职责 |
|---|---|
| [src/index.ts](src/index.ts) | 原生注册和可逆生命周期。 |
| [src/schema.ts](src/schema.ts) | 闭合模型参数与收据校验。 |
| [src/runner.ts](src/runner.ts) | 认证工作区、有界子进程及退出确认。 |
| [src/backend.py](src/backend.py) | 快照、固定转换、QC 和发布。 |
| [src/runtime.py](src/runtime.py) | 实测运行时身份与许可清单。 |
| [tests/test_backend.py](tests/test_backend.py) | 真实 GDAL 语义/拒绝/公开数据测试。 |
| [tests/native.test.mjs](tests/native.test.mjs) | 真实原生服务、执行、拒绝、运行时漂移及卸载。 |
| [test-isolated.py](test-isolated.py) | 隔离的 Host 依赖配置、构建和对打包产物的原生执行测试。 |

收据以路径、角色、字节数与 SHA256 标识每个源文件及生成数据文件，记录运行时/驱动身份、有界元数据和完整内容 QC 哈希。`receipt.json` 是随附清单，不递归哈希自身。`scientificValidation` 保持 `UNVERIFIED`。测试使用合成数据和未修改且带哈希的上游 fixture，附[来源和许可记录](tests/data/public/sources.json)；真实业务与科学验证仍未完成。官方 GeoJSON point 是缺少 CRS 的拒绝案例；官方 `byte.tif` 覆盖两个栅格 profile。

内置解码器表按格式接入包内处理器。已批准的 codec 接收 `gis.extension.invoke.v1`，其中有 `kind: "codec"`、通过 schema 验证的 `params`、`inputs.source`、`output_dir: "/output"` 和 `decode` 对象。该对象包含格式、选择器、限额和暂存的 `input_path`。用于审批试运行的 codec 也接受共用的基础调用字段。运行器在 `/extension` 只读挂载已验证的载荷，并按已签名的 CPU 或科学计算配置离线执行。codec 返回 `{ value, files }`，其中 `files` 列出 `/output` 下的单层文件名。运行器在发布前验证完整产物集合。

</details>

-----


<a id="further-exploration"></a>
## 进一步阅读

- [架构](../../../docs/architecture.zh.md) — 原生服务与组合。
- [测试](../../../docs/testing.zh.md) — 证据层面与快照。
- [子进程提供方](../../subprocess/subprocess-local/README.zh.md) — 受管本地执行。
- [公开 fixture 来源](tests/data/public/sources.json) — 哈希和许可证据。

-----


<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

隔离验证器将真实原生 peer 装配到指定私有宿主，执行本包的生产 tsdown 配置，保留独立的 `lib/types` 声明，再使用原始包清单打包。验证器检查声明的 `lib/index.js` 载荷和字节相同的 Python 模块，然后通过解包入口与真实原生服务调用四个严格转换配置。将 `GIS_TEST_SCENES` 指向干净样本目录，`GIS_TEST_READBACK` 指向单独的空目录，可执行两种导入并保留输出供[独立核验](tests/readback.py)。用 `--offline-modules` 复用预装外部依赖。验证 schema 助手不进入包载荷。`--production-tooling /absolute/private/tooling` 可复用私有 tsdown 0.22.2 安装；否则验证器在私有宿主安装该版本。验证器记录依赖版本、载荷哈希和每条构建/测试命令。Python 测试与宿主验证器使用同一批准的 GDAL 解释器。生成产物、运行时清单、依赖安装与缓存留在源树外。此源码包不启动应用。

</details>

## 工作流执行

批量转换工作进程申请一个 CPU 线程。发布前，适配器核对暂存 receipt.json 中的文件、摘要和检查结果是否与已验证的工作进程结果一致。

<a id="model-experience"></a>
## 模型体验

### 固定 profile 批次转换

#### What the model sees

`gis_io_convert.batch` 的工具 schema，以及带路径、哈希、驱动元数据和 QC 结果的有界 JSON 收据。源数据不注入上下文。拒绝提供可操作消息；中断/未知结果要求重试前检查收据。

#### Token effect

Schema 增加固定工具定义 token。收据大小随项数、字段和波段增长，受配置上限约束，不含原始要素与像元。不声称减少 token。

#### KV Cache effect

挂载组合的工具定义保持稳定。每份不同收据改变后续转录 token。未实现 KV-cache 优化。

### 显式格式解码

#### What the model sees

`gis_format_decode` schema，以及包含解码值、产物证据和 codec 快照标识的有界结果。

#### Token effect

工具 schema 增加固定 token。解码值受 1 MiB 结果上限和部署输出限额约束。

#### KV Cache effect

切换活动快照时工具定义保持稳定。返回的值和证据可能改变转录 token。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作


以下限制适用于已验证的运行时和打包方式。

- 仅测试 Linux `/proc` 及支持排他原子目录发布的文件系统。
- 仅验证 GDAL 3.11.5 和六个固定 profile；完整系统运行时须另行部署并核验。
- 拒绝空/null 几何、空层、丰富元数据和不支持类型；科学有效性和 业务适用性仍未验证。
- GDAL 配置不是进程隔离；不可信文件仍需 OS 级部署隔离。
- 快照在读取时及发布前后核验源文件，发布后再次核验根目录和输出路径对应的描述符。任意并发 OS 写者仍可在最后检查后更名或改源；部署须排除并发命名空间修改。检测到提交后的变化返回 `RECOVERY_REQUIRED` 并保留成果，调用者须检查原 pin 目录及收据，不可盲目重试。保证针对已验证快照，不能冻结源文件。
- 运行时分发/许可批准未闭合；本包没有生产就绪的运行时 bundle。
- 打包产物的原生执行测试使用原生 Session 和执行载体，覆盖注册、工具调用和卸载。LLM 对话重放与公开配置档启动尚未验证。
- 科学格式内置解码支持直角网格或仿射网格、对齐的点坐标和数值序列。曲线网格、HDF5 外部存储和 Zarr 分片需要转换为受支持的布局或使用已批准的 codec。自定义 codec 接收一个普通文件，可按其 schema 接收归档。
