---
description: "在 GIS 工作台分析城市地块与建筑，评估空间统计和插值结果，并对比经核验的工作流运行。"
---

# 城市矢量分析、空间统计与跨运行对比

[English](vector-analytics.md) | 中文

<a id="what-problems-it-solves"></a>

## 解决什么问题

分析哪些建筑靠近地块或与规划区重叠。保留 UTF-8 中文属性，核对坐标参考系（CRS），并在以米为单位的投影坐标系中处理距离。修复无效几何，逐要素生成缓冲区，求取多边形图层的交集，按空间关系连接，再将 GeoPackage 与地图打包为一个 ZIP。在二维地图上点选要素后，可将它附到后续提问。

用全局 Moran’s I 检验多边形属性的空间自相关性。用监测站的空间留出样本比较反距离加权（IDW）和经批准的普通克里金法。在同一会话中对比各次运行的核验指标，并下载可在电子表格中安全打开的 CSV。

**目录**

- [解决什么问题](#what-problems-it-solves)
- [准备数据并启用能力](#prepare-data-and-activate-capabilities)
- [直接这样跟 AI 说](#ask-the-ai-directly)
- [操作工作台并检查结果](#use-the-workbench-and-check-results)
- [核验成果与科学边界](#verify-deliverables-and-scientific-limits)
- [常见错误与快速恢复](#recover-from-common-errors)

<a id="prepare-data-and-activate-capabilities"></a>

## 准备数据并启用能力

在已授权工作区的根目录或 `projects/urban-study` 这样的可见子目录打开工作台。工作区根目录以下的会话路径若含以点开头的部分，元数据索引会拒绝访问。使用相对会话的路径和已关闭的 GeoPackage，确保没有活动的 SQLite 附属文件，并提前建好矢量输出的父目录。[工作台配置](operations.zh.md)

| 输入 | 准备工作 |
| --- | --- |
| 地块、建筑和规划区 | 将各图层存为 GeoPackage，保留 `名称`、`用途` 等 UTF-8 字段。叠加与空间连接的字段名须以字母开头，加上前后缀也不能超过 63 个 UTF-8 字节。使用准确的 ASCII 图层名，以字母开头，后接最多 62 个字母、数字或下划线。 |
| 输出文件与地图 | 使用 `parcel-buffer.gpkg`、`urban-map.png` 等 ASCII 文件名。用 `map.produce` v1 制图时，准备与叠加图层使用同一受支持投影坐标系的单波段 GeoTIFF，以及配套的分级样式 JSON。v1 PNG 和交付 ZIP 存在会话根目录。ZIP 文件名须以 ASCII 字母开头，后接最多 80 个 ASCII 字母、数字、下划线或连字符，以 `.zip` 结尾。 |
| 监测站 | 先准备 UTF-8 CSV，包含站点 ID、经度、纬度、数值观测、时间和单位。核对原始 CRS、观测时段及空间支撑范围。为 IDW 准备投影后的二维点 GeoPackage。克里金使用的 `observations.json` 须包含相同的点坐标与观测值，并指定预测目标坐标。普通克里金接受 3 至 400 个观测站点和 1 至 2,000 个目标坐标。对比前先处理重复坐标，并记录缺失值的处理方式。保留原始 CSV。 |
| 行政边界 | 用于界定和核对研究范围。计算全局 Moran’s I 时，准备带唯一 ID 和非常量数值字段的多边形，例如按行政区汇总的站点观测值。请宿主操作人员在 `stat-pattern` 中登记数据集、图层、ID 字段和允许使用的数值字段。登记时使用 ASCII 标识符。核对所选多边形是否构成预期的邻接图。 |

| 操作 | 适用的 CRS |
| --- | --- |
| 用 `vector.reproject` 重投影 | 地理坐标系为 `EPSG:4326`。工具支持 `EPSG:4326` 与 `EPSG:32654` 双向转换，并支持将位于 UTM 18N 带内的图层从 `EPSG:4326` 转至 `EPSG:32618` 或 `EPSG:26918`。选择目标坐标系前，先核对研究区的覆盖范围。 |
| 缓冲、叠加和连接 | 缓冲使用以米为单位的投影坐标系。叠加接受定义一致的双轴 EPSG 坐标系，单位可为米或地理坐标的度。以度为单位时，叠加在经纬度平面上进行。空间连接要求声明的 CRS WKT 完全一致。整条流水线使用同一个适合当地的米制投影。 |
| Moran’s I 和插值 | 多边形邻接使用存储的坐标。IDW 请求须声明与点图层一致的双轴投影 EPSG 坐标系。工具接受米或英尺，不转换单位。克里金使用相同的投影坐标和研究元数据。 |

桌面 Launcher 的**地块制图**预设会选中 `gis-pack-vector-data` 和 `gis-pack-cartography-pro`。添加**空间分析**（`gis-pack-spatial-analytics`）以纳入统计插件，然后核验实例。选包不会配置后端，也不会批准数据或扩展。agent（智能体）可通过 `gis_set_active_tools` 按规范工具名申请在下一步使用符合条件的 `lib/` 工具。[启用整合包](operations.zh.md#activate-domain-tools)

**可信宿主配置。** 计算 Moran’s I 前，为 `stat-pattern` 配置 `workspaceRoot`、`backendRoot` 和 `datasets`。运行 IDW 前，核对 [profiles.json](../../packages/gis/bundle-manifest/profiles.json) 中 `stat-interpolation` 的设置是否与宿主的 Python 和 GDAL 运行环境、`trustedRoots` 及资源限额相符。如需覆盖，提供完整的插件配置。

在已构建的可信源码目录中，将 `GIS_PACK_CONFIG` 指向一份私有 JSON 文件，用 `gis-stat-pattern` 作为配置键，覆盖 IDW 配置时再加入 `gis-stat-interpolation`。桌面的 [packs.ts](../../packages/gis/launcher-core/src/packs.ts) 调用编译器时不传入此变量。请运维人员将 `node packages/gis/bundle-manifest/compile.mjs --patch gis-pack-spatial-analytics` 的输出保存为私有 Cordis 覆盖文件，用 `dsh --profile gis-core --patch <file>` 启动。[宿主覆盖配置](../../packages/gis/bundle-manifest/README.zh.md#business-profile-compiler)

为克里金启动可信宿主前，运维人员必须另行用绝对路径设置 `GIS_EXTENSION_STORE_ROOT` 和 `GIS_EXTENSION_PUBLIC_KEY_PATH`，将公钥放在扩展存储目录外，并配置已签名的撤销日志。离线试跑 `lib/` 中的 `spatial-ml-attribution` 算子，核对试跑结果并明确批准对应内容。宿主使用受信的 Ed25519 密钥签名并启用核验通过的快照。[扩展配置](../../packages/gis/plugin-activation/README.zh.md) · [扩展审批](../../packages/gis/agent-plugin-creation/README.zh.md)

Launcher 中的创造模式需要用 `--include-dev` 暂存的发行版，并对开发包单独授权。快照可用后，调用 `gis_extension_run_operator`，指定 `extension_id: spatial-ml-attribution`、`mode: kriging` 和输入别名 `observations.json`。在工作流中锁定获批的快照。

<a id="ask-the-ai-directly"></a>

## 直接这样跟 AI 说

将提示词复制到对话中，用研究数据的实际路径、字段和 CRS 替换示例。城市分析示例要求数据位于 UTM 18N 带内，并已准备好目标坐标系下的 `basemap.tif` 与 `basemap-style.json`。

### 分析地块与建筑

> 检查 `parcels.gpkg`、`buildings.gpkg` 和 `zones.gpkg` 的图层与 CRS。如有无效多边形，先用 `vector.geometry.repair` 和 `make_valid` 修复，再重投影。使用 `vector.reproject` 将支持转换的输入统一到 `EPSG:32618`，核对转换后的几何。用 `vector.buffer` 给地块做 50 米缓冲，设置 `dissolve: false`，保留 `名称` 和 `用途`。用 `vector.overlay.intersection` 求缓冲区与规划区的交集。再用 `spatial.relate` 以建筑为 A、交集图层为 B，按 `intersects` 做左连接，将 B 的 `用途` 加上 `zone_` 前缀，并报告没有匹配和有多个匹配的建筑。将连接结果存为 `building-relations.gpkg`。检查失败时先暂停并说明原因。用 `map.produce` v1 在 `basemap.tif` 上叠绘交集图层 `overlay`，使用 `basemap-style.json` 生成标题为「城市暴露分析」的 `urban-map.png`。调用 `gis.delivery.export`，用 `bundle-mixed-v1` 模式将连接结果与 PNG 打包为 `urban-delivery.zip`，填写两个产物各自准确的工具调用 ID。

### 对点选的要素继续提问

> 使用这条消息附带的要素，告诉我它的图层、要素 ID、可用属性和范围。如果没有选区附件或选区已过期，请让我重新添加。

### 计算全局 Moran’s I 并评估插值

> 针对已登记的 `districts` 多边形图层，使用 `district_id` 作为观测 ID，先用 `spatial.weights.inspect` 检查 Queen 邻接权重，再用 `spatial.pattern.analyze` 分析 `mean_obs`，使用行标准化权重、随机种子 42 和 999 次置换。报告全局 Moran’s I、双侧置换 p 值、有效观测数、排除记录及孤岛。在当前会话中，为同一批投影后的站点观测拟定两次独立的工作流运行。用 `spatial.interpolate` 执行 IDW，用获批的 `spatial-ml-attribution` 算子的 `kriging` 模式执行普通克里金，选择球状变异函数。两次运行使用相同的观测字段、单位、支撑范围、CRS、块大小、折数、随机种子和网格原点。将克里金的 `validation.origin` 设为 IDW 范围的左下角，两次运行各用独立的输出位置。请先展示验证设置和输出路径，等我批准。两次运行完成后，报告汇总的 RMSE、MAE、偏差和实际计分的留出站点数。确认计分站点一致后再比较误差。

### 对比运行并导出

> 帮我找出本会话中已完成的 IDW 和克里金运行。检查数据集和数据划分是否一致，以及 RMSE、MAE、偏差的定义、单位和公式版本是否匹配。以 IDW 为基线，告诉我哪些行能计算数值差。标出不匹配项，不对这些值做减法。请指引我在「工作流」页签下载宿主生成的 `workflow-comparison.csv`。

<a id="use-the-workbench-and-check-results"></a>

## 操作工作台并检查结果

### 点选并添加要素

1. 通过 **预览成果** 或文件面板打开 GeoPackage。在 **交互地图** 中选择图层并点击一个可见要素。在选区摘要中核对高亮要素、图层和 CRS。
2. 点击 **添加选择到对话**，将选区放入对话输入框。宿主签发绑定到该会话的 nonce，预览根据 `expiresAt` 显示剩余有效时间。倒计时结束前，带着附件发送问题。
3. 过期后点击 **清除并重选**，一键清除高亮。在输入框中移除还在的旧附件，再点击要素并添加新选区。

![选中的建筑缓冲区、对话输入框中的附件及选区摘要中的剩余有效时间](../assets/manual/manual-urban-vector-selection.png)

![打开矢量成果、点选要素并添加到对话输入框](../assets/manual/manual-demo-vector-selection.webp)

中文界面的 **矢量处理与空间关联** 卡片会显示可用信息，例如输出要素数、坐标系和成果路径。展开 **原始参数与输出** 可核对实际调用的输入和结果。

### 对比运行并下载表格

批准各次工作流运行前，核对输入、空间划分与输出路径。运行完成后，打开 **工作流**，展开 **跨运行对比**。从当前会话中选择至少两次运行，选定 **基线**，然后点击 **生成对比**。[核对并运行工作流](workflows.zh.md)

表格按运行显示核验值，并将不兼容的分组标为 **不可比**。切换基线后重新生成表格，查看相对于新基线的差值。点击 **下载 CSV** 保存 `workflow-comparison.csv`。LiveShare 只向会话所有者开放对比和导出。

![监测站研究摘要，包含全局 Moran’s I 以及 IDW 和普通克里金的空间留出误差](../assets/manual/manual-spatial-stats-comparison.png)

<a id="verify-deliverables-and-scientific-limits"></a>

## 核验成果与科学边界

| 核验项 | 核对内容 |
| --- | --- |
| 几何与逐对比较预算 | 核对输出的几何是否有效、XY 坐标是否有限，以及声明的 CRS 是否正确。叠加要求非空多边形要素，并拒绝 Z/M、曲线和自相交。叠加的独立核验以两侧输入要素数的乘积计算逐对比较开销。超出部署上限时缩小研究范围。空间连接要检查候选数和匹配对数，并抽查预期的一对多匹配。 |
| 不融合的缓冲区 | 设置 `dissolve: false` 时，检查每个源要素是否对应一个输出要素，核对原有字段定义、中文属性值和空值。缓冲区重叠仍可能产生多条匹配。 |
| 工程交付 ZIP | 在 `bundle-mixed-v1` 模式中，使用连接结果的准确记录路径和生产该结果的 `callId`，以及同一会话里生产 PNG 的 `mapCallId`。检查 `data/source.gpkg`、`map/map.png`、`report.json` 和 `MANIFEST_SHA256.json`。对照清单与回执，核对归档成员的 SHA-256 和生产者标识。归档核验确认字节完整性。 |
| 空间统计 | `stat-pattern` 对登记的多边形字段给出一个全局 Moran’s I。局部空间关联指标（LISA）不在其范围内。解读 p 值前先核对权重、排除记录与置换假设。评估插值误差时，同时检查计分站点数和覆盖率。站点落在训练凸包之外或超出 IDW 搜索条件时，实际计分的留出站点可能不同。 |
| 指标可比性 | 经核验的 `metricFacts` 中，`dataset`、`split`、`name`、`unit`、`definition` 和 `formulaVersion` 都一致，才能归入同一个组。差值为所选运行值减去基线值，要求同组内两次运行各有且仅有一个数值观测。同名异组指标会标记为 `incompatible`，不同单位之间不计算差值。 |
| 结果时效与 CSV | 所选运行的 `revision` 或 `leaseGeneration` 变动后，当前显示的对比会失效。请重新生成后再下载。宿主核验当前检查点证据，遮盖对比字段中的私有路径，并在看起来像公式的 CSV 单元格前加一个英文单引号。 |

<a id="recover-from-common-errors"></a>

## 常见错误与快速恢复

| 症状 | 恢复方式 |
| --- | --- |
| 连接或工作流报 `CRS_MISMATCH` | 检查两侧存储的 CRS 定义及单位。先把有效输入重投影到共同支持的 CRS，再更新后续步骤的图层引用。内置工具不支持所需的转换组合时，使用经过核验的预处理流程。 |
| 几何无效或自相交 | 使用 `vector.geometry.repair` 和 `make_valid` 生成新 GeoPackage。如果有效结果需要从单几何提升为对应的 Multi 类型，核对后允许使用 `preserve_multi`。检查修复结果后再试。 |
| 图层名或输出文件名被拒绝 | 用准确的 ASCII 图层名重新打开数据集。输出改用尚未占用的 ASCII 文件名和所需扩展名。`map.produce` v1 和 ZIP 都使用会话根目录下的文件名，例如 `urban-map.png` 或 `urban-delivery.zip`。 |
| 选区过期或 nonce 无效 | 移除输入框中的旧附件。出现 **清除并重选** 时点击该按钮。文件已变动时刷新预览，再在同一会话点选并添加要素，在倒计时结束前发送。 |
| `incompatible` 或没有数值差 | 检查数据集、数据划分、单位、指标定义与公式版本。IDW 与克里金还要检查计分站点是否不同。统一输入并核对验证设置后再运行。同组存在多个值或缺少基线值时，先检查观测值，再调整参与对比的运行。 |
| 对比表为空 | 选择含当前已核验 `metricFacts` 且带数据集和数据划分的运行。各次运行均有指标但没有同质分组时，表格可能有各自的指标行，但没有差值。完成或重跑能生成可比证据的工作流步骤。 |
| 通过 LiveShare 查看 | 只读分享只允许在授权范围内查看。即使分享允许写入，对比与 CSV 导出仍仅向会话所有者开放。请所有者运行对比并下载 CSV。 |
