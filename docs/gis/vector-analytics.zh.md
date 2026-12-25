---
description: "执行矢量叠加、本地空间 SQL 查询、路网可达性、空间统计与跨运行对比。"
---

# 城市矢量分析、空间统计与跨运行对比

[English](vector-analytics.md) | 中文

<a id="what-problems-it-solves"></a>

本手册对应**能力体系 2（空间数据格式、基础算子与出图能力）**中的矢量与空间统计模块：覆盖几何清洗、缓冲叠加、空间连接、会话级空间 SQL、选区统计、路网可达性、空间自相关与插值评估。

**目录**

- [前提与整合包](#prepare-data-and-activate-capabilities)
- [矢量分析与空间 SQL](#ask-the-ai-directly)
- [地图选区与局部统计](#inspect-selection-and-local-counts)
- [路网可达性与空间插值](#analyze-networks-and-interpolate)
- [成果核验与对比](#use-the-workbench-and-check-results)
- [故障排查](#recover-from-common-errors)
- [运行边界](#verify-deliverables-and-scientific-limits)

<a id="prepare-data-and-activate-capabilities"></a>

## 前提与整合包

在已授权的可写工作区运行，编辑后关闭 GeoPackage；保持 UTF-8 中文属性，缓冲与面积计算采用米制投影 CRS，原件与成果分开存放。[工作台配置](operations.zh.md#choose-and-verify-packs)

| 任务 | 签名整合包 | 数据与环境 |
| --- | --- | --- |
| 岷江走廊矢量分析与空间 SQL | `gis-pack-vector-data.dspack` | 对齐至 `EPSG:32648` 的水系、铁路、车站、居民点与子流域面，岷江干流单独存层。 |
| 下曼哈顿地块制图 | `gis-pack-scenario-parcel-map.dspack`（引用矢量数据与专业制图整合包） | 裁切到同一研究区的 `EPSG:26918` 地块与建筑轮廓，需支持中文字体的 PyQGIS/GDAL 渲染环境。 |
| 路网可达性 | `gis-pack-scenario-accessibility.dspack`（引用矢量数据与空间分析整合包） | 获批的米制投影有向路网（静态距离或时间成本）与已知设施节点。 |
| 降水统计与插值 | `gis-pack-spatial-analytics.dspack` | 2024 年 1 月 24 日的 42 个 NOAA GHCN-Daily 站点（`EPSG:26918`）与站点分区面（`station_id`、`precipitation_mm`）。 |

以上步骤基于本地文件运行；外部 PostGIS 数据源须由管理员单独授权并核对 CRS 与要素编号。[整合包启用](operations.zh.md#activate-domain-tools)

<a id="ask-the-ai-directly"></a>

## 矢量分析与空间 SQL

### 岷江缓冲与子流域连接

1. 只读检查水系、铁路、车站、居民点与子流域的统一米制 CRS、几何有效性及边界拓扑。
2. 对独立的岷江干流层作两侧 1 千米缓冲，叠加提取范围内的居民点或车站并另存。
3. 将居民点按位置连接到子流域，按子流域统计有名居民点并单独报告未匹配点数。

> 筛选岷江干流 1 千米范围内的居民点。另存选中要素并报告数量。

**预期结果。** 缓冲筛出 13 条居民点；子流域连接保留全部 312 条有名居民点，未匹配数为 0。

![川西矢量分析成果与要素数量](../assets/manual/sichuan-vector-processing.png)

### 下曼哈顿地块计数与覆盖率

1. 统计与各地块相交的建筑数并保留零计数地块（跨地块建筑分别计入各相交地块）。
2. 计算覆盖率时按地块边界裁切建筑面、防止面重叠重复计面积，以地块面积作分母。
3. 保存统计表与成图，按图例汇总分布特征。

> 统计与各地块相交的建筑数量，保留计数为零的地块。保存统计结果并按数量制图。

**预期结果。** 下曼哈顿共 799 个地块，其中 16 个为零相交，最大相交数为 11 栋建筑。

![按相交建筑数量着色的下曼哈顿地块](../assets/showcase/parcel-map.png)

### 本地空间库 SQL 查询

1. 选用 `gis-pack-vector-data.dspack` 时，由操作员在私有空间库目录白名单绑定当前会话 ID，并登记 GeoPackage 摘要、修订号、主键及类型化字段。
2. 在图层投影坐标系（川西为 `EPSG:32648`）下指定查询窗口，调用 `gis_spatial_db.query` 执行单图层原生空间 SQL 并保存明细。
3. 使用 OGR 或 SQLite 独立核对行数、站点类别与子流域面积。

> 请以 UTM 48N 东坐标 363000–372000 米、北坐标 3427000–3435000 米为都江堰窗口，用空间 SQL 查询已登记的 `stations` 和 `subbasins` 图层，统计相交要素、保存两份明细并附上对应 SQL。

**预期结果。** 会话级原生 SQL 查询命中 37 个站点和 6 个子流域（`QC: PASS`），与独立 OGR 和 SQLite 复核一致。

![都江堰站点与子流域的空间 SQL 查询及坐标核查说明](../assets/manual/sichuan-spatial-sql.png)

<a id="inspect-selection-and-local-counts"></a>

## 地图选区与局部统计

1. 在地图或属性表中选中要素，点击**添加选择到对话**并确认草稿附件名称。
2. 查询所附记录或在明确空间子集（如岷江缓冲带、子流域连接结果）内统计局部指标。
3. 对照原始地名与要素类型核验回复；涉及派生工作流时先核对四项审批摘要再执行。[工作流审批](operations.zh.md#use-the-workbench-and-review-approvals)

> 请告诉我附件记录的名称和要素类型。

**预期结果。** 回复准确识别当前选区（如替换过期都江堰选区后识别为映秀镇）。

![地图和属性表中选中的川西居民点](../assets/manual/map-feature-selection.png)

<a id="analyze-networks-and-interpolate"></a>

## 路网可达性与空间插值

### 路网可达性

1. 提供固定版本的路网清单、设施节点及与路网单位一致的正数阈值（米或秒）。
2. 指定出向或入向分析，对照保存的最小成本核对各阈值内可达节点数。[路网可达性契约](../../packages/gis/network-access/README.zh.md#deployment-and-contract)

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

**预期结果。** 31 个有预测留出站点的 RMSE 约为 `0.557 毫米`，其余 11 个站点计入覆盖率分母。

<a id="use-the-workbench-and-check-results"></a>

## 成果核验与对比

1. 在结果卡核对图层名、要素数、CRS 与输出路径，并用独立 GIS 工具重开核验。
2. 在**工作流 → 跨运行对比**中仅对比输入、划分、单位与指标定义一致的同会话已完成运行。
3. 核对报告无误后导出对比 CSV。[批处理对比](workflows.zh.md)

**预期结果。** 成果与源数据及参数一致，导出 CSV 与所选运行及基线一致。

<a id="recover-from-common-errors"></a>

## 故障排查

| 现象 / 错误码 | 原因 | 处理方法 |
| --- | --- | --- |
| 选区已过期 | 草稿引用了超时选区。 | 移除旧附件，重新选择要素并附加。 |
| 图层偏移或距离异常 | CRS 标注或坐标单位有误。 | 暂停叠加，与提供方核实 CRS 与单位后基于原件重投影。[坐标纠偏](operations.zh.md#recover-from-common-errors) |
| 叠加超出资源预算 | 研究范围超过本机预算。 | 缩小至有效子集并检查资源后重试。 |
| 审批或对比已过期 | 输入或运行修订发生变化。 | 核对变更输入、重新审批并重新生成对比后再导出 CSV。[审批恢复](operations.zh.md#recover-from-common-errors) |

<a id="verify-deliverables-and-scientific-limits"></a>

## 运行边界

- **指标语义。** 缓冲衡量距离邻近；建筑计数衡量接触数，裁切面积比衡量覆盖率；全局莫兰指数反映所选邻接规则下的整体空间关联。
- **路网可达性。** 基于预定位设施节点与静态权重，实际通行规则与外业覆盖须另行核验。[路网限制](../../packages/gis/network-access/README.zh.md#known-limitations-and-deferred-work)
- **插值对照。** 普通克里金通过单独核验的固定扩展提供；与 IDW 做误差对照须使用完全一致的站点、日期、空间分折与覆盖率分母。[返回总览](../../README.zh.md)
