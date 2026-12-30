---
description: "速查七个专业领域所需的整合包、计算配方、预期结果与核验方法。"
---

# 专业领域计算速查

[English](domain-recipes.md) | 中文

<a id="what-problems-it-solves"></a>

按源数据和计算任务查找配方。各配方列出输入、核验步骤及示例数据的参考结果。请在已授权的可写工作区中操作并保留源数据副本，由操作员核验整合包、登记输入并批准输出路径。[整合包启用](operations.zh.md#activate-domain-tools)

| 领域 | 签名整合包 |
| --- | --- |
| [矢量分析与本地空间 SQL](#vector-and-spatial-sql) | 叠加与 SQL 使用 `gis-pack-vector-data.dspack`。地块图使用包含矢量数据与专业制图的 `gis-pack-scenario-parcel-map.dspack`。 |
| [地形派生、视域与水文](#terrain-viewshed-and-hydrology) | 使用 `gis-pack-terrain-hydro.dspack` 或包含地形与专业制图的 `gis-pack-scenario-watershed-map.dspack`。使用 QGIS 后端时另加 `gis-pack-qgis.dspack`。 |
| [科学栅格与列式格式](#scientific-formats) | 使用 `gis-pack-foundation.dspack`。内置 NetCDF、HDF5、Zarr 和 GeoParquet 解码须使用 `L1_OCI` 与预构建的 `gis-oci-sci:v9` 镜像。 |
| [路网可达性与空间统计](#network-and-spatial-statistics) | 路网使用包含矢量数据与空间分析的 `gis-pack-scenario-accessibility.dspack`，统计与插值使用 `gis-pack-spatial-analytics.dspack`。 |
| [激光点云与航测重建](#pointclouds-and-photogrammetry) | LAZ/LAS 和 DSM 使用 `gis-pack-3d-pointcloud.dspack`，航片使用 `gis-pack-photogrammetry.dspack`，两者合用可选 `gis-pack-scenario-aerial-reconstruction.dspack`。 |
| [控制网平差与 GNSS 定位](#surveying-and-gnss) | 平差与定位使用 `gis-pack-geodesy-survey.dspack`。需同时处理测量数据与点云时，使用 `gis-pack-scenario-survey-model.dspack`。 |
| [QGIS 目录配方速查](#qgis-catalog-recipes) | 目录配方使用 `gis-pack-qgis.dspack`，地块制图另加 `gis-pack-scenario-parcel-map.dspack`。 |

将运行中的实例切换到配方所需的场景整合包前，在**设置 → 整合包管理**中点击**预览切换**（`preview-pack-switch`），核对整合包与工具的变化。切换（`switch-packs`）完成后，在内容中心核对当前整合包和工具可用性，再执行配方。

[成果核验与故障排查](#recover-from-common-errors) · [GDAL/OGR 配方排障](#gdal-ogr-error-guidance) · [科学边界与运行限制](#honest-boundaries-and-advanced-tips)

<a id="vector-and-spatial-sql"></a>

## 矢量分析与本地空间 SQL

缓冲与面积计算使用米制投影 CRS，保留 UTF-8 属性，编辑后关闭 GeoPackage。将 OpenStreetMap 水系、铁路、车站、居民点与子流域对齐至 `EPSG:32648`，岷江干流单独存层。地块示例使用裁切至同一下曼哈顿范围的 `EPSG:26918` NYC Open Data 地块与建筑轮廓，并准备支持中文字形的 PyQGIS/GDAL 渲染环境。

### 岷江缓冲与子流域连接

1. 只读检查水系、铁路、车站、居民点与子流域的统一米制 CRS、几何有效性及边界拓扑。
2. 对独立的岷江干流层作两侧 1 千米缓冲，叠加提取范围内的居民点或车站并另存。
3. 将居民点按位置连接到子流域，按子流域统计有名居民点并单独报告未匹配点数。

原生 `vector.buffer` 工作流步骤通过读回、几何与字段模式检查后，内置提取器计算 `featureCount` 和 `areaM2`。节点证据以 `verifiedFacts` 提供这两项指标，步骤回执通过 `metadata.verifiedFactsDigest` 绑定它们。[工作流回执](workflows.zh.md#use-the-workbench-and-confirm-the-run)

> 筛选岷江干流 1 千米范围内的居民点。另存选中要素并报告数量。

**预期结果。** 缓冲筛出 13 条居民点。子流域连接保留全部 312 条有名居民点，未匹配数为 0。

![川西矢量分析成果与要素数量](../assets/manual/sichuan-vector-processing.png)

### 下曼哈顿地块计数与覆盖率

1. 统计与各地块相交的建筑数并保留零计数地块（跨地块建筑分别计入各相交地块）。
2. 计算覆盖率时按地块边界裁切建筑面、防止面重叠重复计面积，以地块面积作分母。
3. 若 GDAL/OGR 配方需要 GeoPackage，先用 `gis_io_convert.batch` 的 `vector_geojson_to_gpkg` 转换符合要求的地块 GeoJSON，也可直接使用已准备的 GeoPackage。保存统计表，并用 `map.produce_cartography` 渲染地图。[转换说明](creation-mode.zh.md#recover-from-common-errors)
4. 按图例汇总分布特征。若要将经核验的 `layout.png` 以 ZIP 交付，在同一会话中用 `gis.delivery.export` 的 `single-v1` 模式导出。[版式交付](creation-mode.zh.md#honest-boundaries-and-advanced-tips)

> 统计与各地块相交的建筑数量，保留计数为零的地块。保存统计结果并按数量制图。

**预期结果。** 下曼哈顿共 799 个地块，其中 16 个为零相交，最大相交数为 11 栋建筑。

![按相交建筑数量着色的下曼哈顿地块](../assets/showcase/parcel-map.png)

### 本地空间库 SQL 查询

1. 选用 `gis-pack-vector-data.dspack` 时，由操作员在私有空间库目录白名单绑定当前会话 ID，并登记 GeoPackage 摘要、修订号、主键及类型化字段。
2. 使用 `gis_spatial_db.query` 的 `bbox_intersects_v1` 模板，每次查询一个登记图层。按图层投影坐标系（川西为 `EPSG:32648`）指定查询窗口，记录模板、绑定参数和输出文件。说明中展示的 SQL 仅作等价示意。
3. 使用 OGR 或 SQLite 独立核对行数、站点类别与子流域面积。

> 请以 UTM 48N 东坐标 363000–372000 米、北坐标 3427000–3435000 米为都江堰窗口，分别对已登记的 `stations` 和 `subbasins` 图层运行 `bbox_intersects_v1`。统计相交要素，保存两份明细并报告模板、绑定参数及输出路径。

**预期结果。** 会话级原生 SQL 查询命中 37 个站点和 6 个子流域（`QC: PASS`），与独立 OGR 和 SQLite 复核一致。

![都江堰站点与子流域的空间 SQL 查询及坐标核查说明](../assets/manual/sichuan-spatial-sql.png)

这些配方使用本地文件。外部 PostGIS 数据源须由管理员单独授权，并核对 CRS 与要素标识。交互式选区与成图审阅参见[地图选区与目视审阅](visualization-studio.zh.md#map-selection-and-visual-review)。

<a id="terrain-viewshed-and-hydrology"></a>

## 地形派生、视域与水文

使用本地图层可读的可信 `.qgs` 或 `.qgz` 工程。岷江示例采用裁切至 `EPSG:32648` 的 Copernicus GLO-30 DEM，像元为北向上的米制方格，声明 NoData 和 EGM2008 垂直基准。对齐 OSM 干流、城镇、子流域和 DEM。

### 坡度、坡向、山体阴影与流域

1. 打开岷江工程，核对 DEM、河道与居民点对齐情况，以及高程单位、垂直基准、NoData 掩膜、出水口与范围。
2. 分别派生坡度、坡向与山体阴影栅格并保留源 DEM。
3. 在投影 DEM 上执行汇流分析与流域划分，对照河道地形检查出水口位置。[水文配方与限制](../../packages/gis/ext-qgis-processing/README.zh.md#interaction-details)

> 用裁剪后的岷江 DEM 计算坡度、坡向和山体阴影。分别保存三个成果。

**预期结果。** 三份派生栅格可独立打开且与源 DEM 对齐。单独按 735 米水位初筛得到 14,390 个淹没像元，淹没范围延至 DEM 边缘。[初筛限制](#honest-boundaries-and-advanced-tips)

### 地形视域分析

1. 准备声明 CRS 与 NoData 的米制投影 DEM，选用 `gis-pack-terrain-hydro.dspack`。
2. 指定同坐标系观察点坐标、地面以上观察高度及显式最大距离（`max_distance_m`）。
3. 用 GDAL 或 QGIS 重开输出 GeoTIFF，核对尺寸、CRS 以及可见、零值与无数据像元的计数。

> 请用 `data/dem-utm48n.tif` 做一张都江堰附近的通视范围图。观察点东 367700 米、北 3430040 米，观察高度 2 米，最远分析 5000 米，保存为 `sichuan-viewshed.tif` 并报告像元统计。

**预期结果。** 都江堰 5 公里视域生成 335 × 335 的 `EPSG:32648` 栅格，可见像元 6,779 个、零值像元 105,446 个、无数据像元 0 个，与独立 GDAL 回读逐像元一致。零值包含 5 公里半径之外的像元。要统计半径内被遮挡的像元，先按距离单独掩膜，再统计零值。固定 GDAL 后端采用关闭曲率与零折射的直线通视模型。

![都江堰 5,000 米通视像元统计与模型边界说明](../assets/manual/sichuan-viewshed.png)

<a id="scientific-formats"></a>

## 科学栅格与列式格式

使用内置科学解码时，选择 `L1_OCI` 并准备预构建的本地 `gis-oci-sci:v9` 镜像。显式选择 Native（Bubblewrap）时，解码器返回 `SCIENTIFIC_OCI_REQUIRED`。全年降水示例使用 NOAA GPCP 2024 年北美东北部月度和日度 NetCDF 子集，另备月度格网的本地 HDF5、无分片 Zarr v3 和无过滤器 Zarr v2 副本，保留日期、坐标与单位。地理表格示例使用含 GPCP 统计的纽约行政区 GeoParquet 和 NOAA GHCN-Daily 站点 CSV。分别记录站点与格网单位。

1. **目录刷新。** 由主机操作员刷新已登记的 NetCDF、HDF5、Zarr（完整目录及分块）或 GeoParquet 元数据，核对变量、维度、CRS、时空范围、几何列与字段结构。[科学数据元数据刷新](../../packages/gis/metadata-index/README.zh.md)
2. **导出请求。** 指定变量、时间范围与独立输出文件（全年降水导出全部期次，GeoParquet 按原格式复制）。
3. **独立读回。** 核对 GeoTIFF 波段时序、格网尺寸、CRS、单位及缺值掩膜，以及 GeoParquet 几何与边界框。

> 将已登记的月度和日度降水分别导出为 GeoTIFF 时间序列，按原格式复制行政区 GeoParquet 并保留全部字段和几何。列出每份成果的期数或要素数。

**预期结果。** 独立 GeoTIFF 分别含 12 个月度波段与 366 个日度波段。GeoParquet 副本保留全部 5 个行政区与源字段。

![降水时间序列导出成果及行政区 GeoParquet 副本](../assets/manual/scientific-data-import.png)

目录刷新限量读取文件头或文件尾，坐标范围可能仍为未知。取得完整成果摘要时，重开输出并核对实际波段、属性与几何。审批核验完整文件摘要或规范 Zarr 摘要。

<a id="network-and-spatial-statistics"></a>

## 路网可达性与空间统计

路网使用获准的米制投影有向图，采用静态距离或时间成本，并预先定位设施节点。降水示例采用 2024 年 1 月 24 日的 42 个 NOAA GHCN-Daily 站点（`EPSG:26918`）及含 `station_id`、`precipitation_mm` 的站点分区面。

### 路网可达性

在 OCI 模式下，使用内含 `>=3.6.1, <4` 范围内稳定版 NetworkX 的镜像。可达性回执记录实际用于计算的版本。

1. 提供固定版本的路网清单、设施节点及与路网单位一致的正数阈值（米或秒）。
2. 选择出向（从设施出发）或入向（朝设施行进）分析，对照保存的最小成本核对各阈值内的可达节点数。[路网可达性契约](../../packages/gis/network-access/README.zh.md#deployment-and-contract)

> 列出从该设施出发 600 秒内可达的路网节点。使用已批准的有向路网并保存结果。

**预期结果。** 输出包含可达节点、最小成本以及含边界值在内的各阈值计数。

### 全局莫兰指数

1. 启用全局莫兰指数，指向登记资产 `ghcn-voronoi`（图层 `ghcn_moran_voronoi`，标识 `station_id`，字段 `precipitation_mm`）。
2. 采用共边邻接、行标准化权重与 999 次置换检验。

> 按 `ghcn_moran_voronoi` 图层的共边邻接关系计算 `precipitation_mm` 的全局莫兰指数。保存置换检验结果。

**预期结果。** 全局 Moran's I 约为 `0.318`，置换检验 `p = 0.001`。

### 降水插值与交叉验证

1. 对 `ghcn_interpolation_sites` 的 `precipitation_mm` 在 `EPSG:26918` 2 千米格网（东 530,000–640,000 米，北 4,470,000–4,560,000 米）上执行反距离加权插值（距离幂 `2`）。
2. 采用 10 千米空间块三折交叉验证（种子 `20240124`），将无预测站点纳入覆盖率分母。

> 在已设置的格网上对 `precipitation_mm` 做反距离加权插值。保存栅格与空间交叉验证报告。

**预期结果。** 42 个留出站点中有 31 个获得预测，31 个有效站点的 RMSE 约为 `0.557 毫米`。其余 11 个无预测站点仍计入覆盖率分母。

<a id="pointclouds-and-photogrammetry"></a>

## 激光点云与航测重建

处理前记录水平 CRS、高程单位与垂直基准。纽约示例使用兼容的 PDAL、USGS 3DEP 纽约 LAZ、未压缩 LAS 1.2 子集（点格式 1）及米制投影 DSM 格网。

### LAZ 与 LAS 检查及 DSM 格网化

1. **LAZ/LAS 检查。** 用获准 LAZ 读取器检查压缩点云，用专用 LAS 1.2 检查器核对未压缩子集，对照源元数据核验点数、范围与 CRS。
2. **DSM 生成。** 按米制投影坐标生成 DSM（如纽约示例 `EPSG:26918`，东 583,720–584,200、北 4,507,520–4,507,920，4 米格网、6 米搜索半径）并保留校验值。

> 检查已登记的 LAZ 和 LAS 子集，再按给定范围和格网设置从 LAZ 生成 DSM。

**预期结果。** 生成两份检查报告及带校验值的 DSM。GLB 转换、回执核对和浏览器预览参见 [WebGL2 三维地形拾取](visualization-studio.zh.md#webgl2-3d-terrain-picking)。

### 航测影像检查与重建

使用 OpenDroneMap 公开的三张 Aukerman 原始 JPEG，保留 EXIF。提交重建阶段前核对宿主引擎是否就绪。

1. **相机检查。** 核对 EXIF 与相机元数据。16 MiB 是单次请求中全部 JPEG 的总量上限，单张影像也受此上限约束。
2. **重叠匹配。** 调用获准特征匹配器核验相邻航片同名点作为重叠证据。
3. **分阶段引擎检查与重建。** 按阶段确认宿主引擎就绪：COLMAP 用于匹配/稀疏重建，OpenDroneMap 获准配方用于稠密点云/正射图。
4. **成果核验。** 交付前检查输入清单、引擎回执与覆盖范围。

> 检查这些航片和相邻影像的重叠。列出这台主机能执行的重建阶段及各自所需的引擎。

**预期结果。** 产出相机元数据报告、可用匹配像对及明确的阶段引擎就绪清单。

<a id="surveying-and-gnss"></a>

## 控制网平差与 GNSS 定位

使用固定版本 GNU Gama 处理 Stroner 一维水准示例，核对固定基准点、权重与容差。二维导线闭合使用四边 Jezerka 示例。为固定版本的 GeoRinex 准备约克站 RINEX 2.11 观测文件，为 RTKLIB `rnx2rtkp` 准备日本 GSI 0759 RINEX 2.10 观测与星历文件对。

1. **一维水准平差。** 使用 GNU Gama 固定单个基准高程，核对权重与容差后保存待求高程、残差与全局检验报告。
2. **二维导线闭合。** 按项目容差（如平面 0.1 米、角度 60 角秒、高程 0 米）单独执行闭合检验。
3. **GNSS 观测质检。** 通过固定 GeoRinex 检查 RINEX 2.11 扫描历元数、覆盖范围与缺失字段。
4. **单点 GPS 解算。** 使用离线 RTKLIB 处理已登记 RINEX 2.10 观测与星历文件对，保存原始解与逐历元报告。

> 对已登记的水准网做平差，按给定容差检查闭合导线。保存两份报告并标出未通过的检查项。

> 检查约克站观测文件，用已登记的 GSI 观测与星历文件做单点定位。保存质检报告及已解算、未解算历元数。

**预期结果。** 分别生成水准平差、导线闭合、GNSS 质检与 RTKLIB 逐历元定位报告。

![导线闭合检查及离线 GPS 定位报告](../assets/manual/survey-positioning.png)

| 指标 | 含义 | 判读要点 |
| --- | --- | --- |
| 带符号残差 / 最大绝对残差 | 平差高差减观测高差及最大绝对值。 | 结合符号、单位、权重与容差审查大残差。 |
| 95% 全局检验（χ²） | 加权残差与先验单位权方差及自由度的一致性。 | 未通过时须复核观测值与权重再验收。 |
| 平面 / 角度 / 高程闭合差 | 闭合导线各项偏移（米或角秒）。 | 将绝对值逐项对照各自容差。 |
| 扫描历元与缺失字段 | 已检历元及为空/为零的卫星观测码字段。 | 仅在已扫描范围内解读完整性。 |
| 已解算 / 未解算历元 | 有无匹配 RTKLIB 解的观测历元数。 | 对照总观测历元衡量定位可用率。 |

<a id="qgis-catalog-recipes"></a>

## QGIS 目录配方速查

使用 `EPSG:26918` 的 NYC Open Data 地块图层。已安装的目录配方通过获批的 `qgis_process` 可执行文件运行。签名自定义脚本和 `.model3` 快照须在单独授权的开发实例使用 `gis-pack-qgis.dspack` 和 `gis-pack-geoai-dev.dspack`，并遵循[创造模式试跑与签名流程](creation-mode.zh.md#author-and-trial-extensions)。

1. 核验 PyQGIS/GDAL、获批 `qgis_process` 可执行文件及配方目录摘要。[后台处理配置](../../packages/gis/ext-qgis-processing/README.zh.md#interaction-details)
2. 将地块质心与凸包分别输出到独立 GeoPackage。

> 用 QGIS 计算纽约地块质心，将点图层另存为 GeoPackage。报告输出路径。

**预期结果。** 质心输出 799 个点，凸包输出 799 个多边形。

[上文的地块计数图](#vector-and-spatial-sql)按建筑相交数展示源地块。分别重开 Processing 成果核对其几何类型与数量。

<a id="recover-from-common-errors"></a>

## 成果核验与故障排查

在结果卡核对工程、图层名、几何类型、要素数、CRS、单位与输出路径，再用独立 GIS 工具重开成果，对照源数据和已审阅参数核验。

| 领域 | 成果核验 | 现象与处理 |
| --- | --- | --- |
| 矢量与 SQL | 核对 GeoPackage 几何、计数、UTF-8 属性与 CRS，并在 OGR 或 SQLite 中复核 SQL 行数。 | 图层偏移或距离异常时暂停叠加，与提供方核实 CRS 和单位，再用核实后的原件重投影。叠加超出预算时，裁切为较小的有效子集并检查资源后重试。选区过期时清除旧附件并重新选择附加。[坐标纠偏](operations.zh.md#recover-from-common-errors) · [多要素选区恢复与预算](visualization-studio.zh.md#map-selection-and-visual-review) |
| 地形与水文 | 重开栅格，核对对齐、范围、NoData 和出水口位置。 | `gdal:cliprasterbyextent` 出现 `BACKEND_ERROR` 时运行 `gis-doctor` 或在**设置 → 环境诊断**中重新检查，对照宿主 shell 和原生工作进程的 PATH，确保后者可在 `/usr/bin:/bin` 找到 `qgis_process` 及按需使用的 `gdal_translate`。 |
| 科学格式 | 核对 GeoTIFF 的时序、尺寸、掩膜及 GeoParquet 的范围、字段与几何。 | 源文件变更或限量读取令目录陈旧或范围未解析时，刷新已登记输入，从源元数据核实范围。 |
| 路网与空间统计 | 对照含边界值的阈值核对遍历方向与最小成本，核对统计设置及留出点有预测和无预测的数量。 | 输入或运行修订变更后重新审批，重新生成对比后再导出 CSV。[运行恢复](workflows.zh.md#recover-from-common-errors) |
| 点云与航测 | 对照源元数据核对点数、范围与 CRS，按回执核对 DSM 校验值。GLB 核对三角面数、框架、原点和单位。核对航片输入清单、引擎回执与覆盖范围。 | LAS 检查器拒绝压缩输入时，改用获准 LAZ 读取器并生成 DSM。JPEG 请求总量超过 16 MiB 时分批提交并保留 EXIF。引擎检查未通过时保留相机和匹配报告，配置所需的 COLMAP 或 OpenDroneMap 引擎。WebGL2 或 GLB 审批失败、选点过期的处理参见[三维预览故障排查](visualization-studio.zh.md#recover-from-common-errors)。 |
| 测量与 GNSS | 核对基准点、待求点与观测数、权重、带符号残差与各项闭合容差。核对测站标识、GPS 时间、扫描范围及解算与未解算历元比例。 | 定位无法启动时，配置固定版本 GeoRinex 或 RTKLIB，核对测站标识、RINEX 版本及观测与星历文件配对。 |
| QGIS Processing | 核对获批可执行文件与配方摘要，逐个重开输出 GeoPackage 检查 CRS、几何与计数。 | 自定义任务返回 `EXTENSION_NOT_ACTIVE` 或 `EXTENSION_REVOKED` 时，检查快照状态。选用已启用并获批的快照，或停用已撤销快照并审核替代版本。[扩展生命周期与撤销](creation-mode.zh.md#lifecycle-and-revocation) |

<a id="sandbox-runner-errors"></a>

### 沙箱和适配器错误

SAGA GIS、GRASS GIS、OTB、WhiteboxTools、PDAL、OpenDroneMap、OGC Processes、COLMAP 和 RTKLIB 分别报告运行故障和输出质量检查失败。若适配器启动时在沙箱中探测引擎，准入或运行故障可能阻止注册并在加载时报告。`OUTPUT_QC_FAILED` 或 `QC_FAILED` 表示适配器的输出检查失败，例如工作进程返回无效结果。根据报告的检查项修正问题。

| 报告 | 处理方法 |
| --- | --- |
| `RESOURCE_BUSY`，带有 `phase: admission` 和容量报告 | 沙箱操作尚未开始。遵守 `retryable: false`。检查活动租约和可用容量，或缩减资源请求，再决定是否重试。[资源代理恢复](operations.zh.md#recover-broker-leases) |
| `CLEANUP_FAILED`、`OUTCOME_UNKNOWN` 或 `PUBLICATION_UNKNOWN` | 开始后续工作前核查进程退出、临时工作区清理和目标位置。部分适配器要求先完成恢复再接受调用。 |
| OGC Processes 的 `APPROVAL_CONSUMED` 或 `SUBMISSION_UNKNOWN` | 提交标记会消耗审批，即使回读或本地发布失败也保留。远程提交结果未知时，先核实结果，再申请新审批。 |
| PostGIS 的 `REMOTE_STATE_UNKNOWN` 或 `PUBLICATION_FAILED` | 查询准入前遭资源代理结构化拒绝时保留容量报告。远程状态未知时，先核查查询和回滚，再恢复调用。`PUBLICATION_FAILED` 表示查询已结束而成果发布失败，且带有 `retryable: false`。进一步操作前检查目标位置。 |

<a id="gdal-ogr-error-guidance"></a>

### GDAL/OGR 配方排障

调用 `gis_ext_gdal_ogr.run` 时，根据报错类别确定要修改的内容。文件路径相对于会话工作区，使用正斜杠。

| 报错类别 | 处理方法 |
| --- | --- |
| 路径 | 使用已有的输入文件，例如 `data/input.gpkg`。写入时，在工作区已有目录中选择未被占用的文件名，例如 `out/result.gpkg`。 |
| 格式 | 按配方要求使用单文件 GeoTIFF（`.tif` 或 `.tiff`）或 GeoPackage（`.gpkg`）。写入时，输出扩展名须与请求的格式匹配，例如 `GTiff` 和 `out/result.tif`。 |
| 图层 | 将 `layer` 设为现有矢量图层的准确名称。按图层裁剪栅格时，将 `cutlineLayer` 设为非空的面图层，该图层须声明 CRS，并位于 `data/mask.gpkg` 一类文件中。 |
| 参数 | 核对配方要求的参数名、类型与取值范围。设置裁剪范围时，`west` 须小于 `east`，`south` 须小于 `north`。 |

回执保留工作区相对文件路径，并将 CRS 名称等元数据中的宿主绝对路径替换为 `[redacted]`。[GDAL/OGR 适配器与配方](../../packages/gis/ext-gdal-ogr/README.zh.md#troubleshoot-a-call)

<a id="honest-boundaries-and-advanced-tips"></a>

## 科学边界与运行限制

- **指标语义。** 缓冲衡量距离邻近。建筑计数衡量接触数，裁切面积比衡量覆盖率。全局莫兰指数反映所选邻接规则下的整体空间关联。
- **路网可达性。** 基于预定位设施节点与静态权重，实际通行规则与外业覆盖须另行核验。[路网限制](../../packages/gis/network-access/README.zh.md#known-limitations-and-deferred-work)
- **插值对照。** 普通克里金通过单独核验的固定扩展提供。与 IDW 做误差对照须使用完全一致的站点、日期、空间分折与覆盖率分母。
- **淹没初筛与视域。** 735 米水位的初筛结果延至 DEM 边界，格网外情况仍须核实。固定 GDAL 视域后端采用关闭曲率、零折射的直线通视模型。
- **科学格式限制。** 内置读取器支持直角或仿射数值格网、无外部链接、虚拟数据集及外部过滤器插件的自包含 HDF5，以及本地无分片 Zarr v2/v3。解码对分块数、解压字节量和膨胀比有限制。[格式与编解码限制](../../packages/gis/io-convert/README.zh.md)
- **三维与航测范围。** WebGL2 返回格网三角网格交点。LAZ 原始点须单独核查，无法核实的 CRS、高程单位及垂直基准须标为未知。DSM 网格用于核实地表格网化。稠密模型与正射图须依据已配置重建引擎的回执核验。[相机检查限制](../../packages/gis/photo-camera/README.zh.md)
- **测量与 GNSS 范围。** GNU Gama 仅做固定基准一维水准平差。RTKLIB 仅做无差分改正的独立 GPS 解算。外业精度与基准点稳定性须另行核验。
- **QGIS 渲染与桌面。** Mode B 打开 `.qgs` 或 `.qgz`，提供无界面 PyQGIS 预览和 Processing。GeoPDF 图册按独立地理配准单页导出，多页文件由宿主组装并核验。Mode A 交接要求使用 `.qgz` 工程，图层路径须相对工作区。缺少 `xpra` 助手程序通常报告 `MODE_A_UNAVAILABLE`。桌面启动过程中或启动后的故障可报告 `MODE_A_FAILED`。若已开始交接，取消并返回 Mode B。参见 [Mode A 要求](visualization-studio.zh.md#stream-the-optional-mode-a-desktop)与 [Mode B 制图及多页 `atlasQaPolicy` 抽检](visualization-studio.zh.md#qgis-mode-b-cartography)。

预检数据参见[操作入门](operations.zh.md#data-preflight-and-reprojection)，地图审阅参见[可视化工作室](visualization-studio.zh.md#map-selection-and-visual-review)，自定义算子参见[创造模式](creation-mode.zh.md#author-and-trial-extensions)，批处理交付参见[计算流程手册](workflows.zh.md#deliver-engineering-and-ro-crate)，空间留出集的独立评测参见 [GeoAI 手册](geoai.zh.md#interpret-offline-evaluation)。
