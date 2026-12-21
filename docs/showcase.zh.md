# 全 11 大业务领域完整实测展示

[English](showcase.md) | 中文

返回 [Master GIS Harness 首页](../README.zh.md)。本图集完整呈现 Master GIS Harness 全部本地业务包的真实端到端运行结果，覆盖共享底层、全部 7 大均衡核心领域、全部 3 大专业扩展领域以及 Linux / Windows 10 跨平台桌面启动器。所有工作台会话均使用 `deepseek-flash` 与真实本地空间数据，在禁止外部网络请求的离线浏览器中（`1920 × 1080`）采集。文中每一项指标均来自工具输出与独立物理读回核验；界面中的 `UNKNOWN` 徽标表示该文件尚未绑定科学核验收据。

## GIS 手册

- [GIS 快速入门、开箱配置与创造模式](gis/operations.zh.md)
- [城市矢量分析、空间统计与跨运行对比](gis/vector-analytics.zh.md) · [要素点选演示](gis/vector-analytics.zh.md#use-the-workbench-and-check-results)
- [地形水文、专题制图与 QGIS Studio](gis/qgis-studio.zh.md) · [QGIS 预览与视觉质检演示](gis/qgis-studio.zh.md#use-the-workbench-and-check-results)
- [科学数据、批处理汇总与科研复现](gis/workflows.zh.md) · [批处理运行对比演示](gis/workflows.zh.md#use-the-workbench-and-confirm-the-run)
- [多源遥感与 GeoAI 建模评测](gis/geoai.zh.md)
- [三维点云与大地测量](gis/3d-survey.zh.md) · [三维地形拾取示例](gis/3d-survey.zh.md#use-the-workbench-and-confirm-the-selection)

## 工作台示例

| 业务领域 | 对应均衡业务包 | 代表任务与实测读回结果 | 图数 |
|---|---|---|---:|
| [01 · 矢量治理与空间关联](#domain-01) | `gis-pack-foundation`、`gis-pack-vector-data` | 下曼哈顿 230 个地铁入口中 19 个落入洪泛面（19 对相交）+ 逐字节核验混合 ZIP | 1 |
| [02 · 专题制图与点选改图](#domain-02) | `gis-pack-cartography-pro` | 初版 A4 200 dpi 分层设色图 → 点选 FID 3 回传 → 12,195 像元（24.30%）改色为玫红 | 2 |
| [03 · 栅格、地形与静水淹没](#domain-03) | `gis-pack-terrain-hydro` | USGS 3DEP 水位 90 米升至 95 米，连通湿区增加 62.18 公顷 | 1 |
| [04 · 空间统计与 IDW 交叉验证](#domain-04) | `gis-pack-spatial-analytics` | 四折空间分块留出验证覆盖 92/121 样本（RMSE 8.15 米、MAE 7.01 米） | 2 |
| [05 · 全模态遥感与工具懒激活](#domain-05) | `gis-pack-remote-sensing` | 按需懒激活植被专题工具，识别 Landsat 8 有效像元中 41,956 / 65,534 处植被候选（NDVI ≥ 0.5） | 1 |
| [06 · 三维表面与沙箱 WebGL2 拾取](#domain-06) | `gis-pack-3d-pointcloud` | 50,176 顶点 / 99,458 三角面地形 GLB，在 `connect-src 'none'` 离线沙箱中旋转拾取 | 2 |
| [07 · 大地测量、GNSS 与控制网平差](#domain-07) | `gis-pack-geodesy-survey` | GNU Gama 2.33 固定基准平差（8 点、15 观测、环线闭合差 +1.4 毫米） | 2 |
| [08 · 开源专业桌面引擎集群](#domain-08) | `gis-pack-ext-engines` | GRASS GIS 8.4.1 `r.neighbors` 3×3 中值滤波使极差缩小 1.026 米（50,176 像元逐一吻合） | 2 |
| [09 · 摄影测量与正射影像质检](#domain-09) | `gis-pack-photogrammetry` | 博尔德 NAIP 1 米正射镶嵌有效覆盖率 92.35%（163,840 / 177,408 像元），窗内空洞为 0 | 2 |
| [10 · 自由 GeoAI 实验室与 RTX 4060 监控](#domain-10) | `gis-pack-geoai-dev` | 40 轮 YOLO11n 训练与 4 次只读巡检、1.07 × 10⁻⁹ 像素回投精度与诚实跨域边界（`mAP@0.50 = 0.0138`） | 2 |
| [11 · 跨平台桌面启动器与 Windows 10 真机](#domain-11) | 桌面与命令行启动器 + OCI | Linux 与 Windows 10 原生 Tauri v2 启动器 + Windows 10 OCI 50 米洪泛缓冲叠加（43/230 入口、56 对相交） | 5 |

<a id="domain-01"></a>

## 01 · 矢量治理与空间关联

**业务包：** `gis-pack-foundation`、`gis-pack-vector-data` · **实测结果：** 下曼哈顿 39 个洪泛面与 230 个地铁入口按原始点位求交，命中 19 个入口、形成 19 对相交。交付卡核验输出 GeoPackage 为 110,592 字节、混合 ZIP 为 111,703 字节，解包文件与源文件逐字节一致。

**任务提示词：** 清洗 `entrances.gpkg` 的站名首尾空格（保留 `source_fid`、`stop_name`、`borough`），与 `flood.gpkg` 做不加缓冲的相交计数并写入 `outputs/joined.gpkg`，打包 `delivery.zip`，直接按空间关联收据汇总入口总量、命中数、配对数与适用范围。

**工具调用链：** `skill` × 3 → `workspace.discover` × 2 → `gis_metadata_index.query` × 2 → `dataset.schema_validate` × 2 → `dataset.attributes.clean` → `spatial.relate` → `gis.delivery.export`（路径修正重试） → `gis.provenance.query` × 2 → `gis.delivery.export`

**适用范围与边界：** 本会话使用本地 GeoPackage（未启用 PostGIS）。采用 NYC DOT / NYC Open Data 与 FEMA 初步洪泛图做原始点位初筛；50 米缓冲对比详见[领域 11](#domain-11)。

![矢量空间关联完整中文对话、地图叠加与联动属性表](assets/showcase/01-vector-join.png)

<a id="domain-02"></a>

## 02 · 专题制图与点选改图

**业务包：** `gis-pack-foundation`、`gis-pack-cartography-pro` · **实测结果：** 第 1 轮生成罗利样区 A4 横版 200 dpi 分层设色图（USGS 3DEP）。在右栏点击高程带代表点 FID 3 后，服务端签发一次性选择凭证回传对话，智能体将 90–100 米高程带（12,195 像元，占 24.30%）突出为玫红色，并完整保留初版图件。

**任务提示词（2 轮）：** 第 1 轮按 `style.json` 将 `raleigh.tif` 制作成中文分层设色图（A4 横版、200 dpi、注明 USGS 3DEP），保存为 `outputs/map.png`。第 2 轮在 `bands.gpkg` 中点选一个高程带并回传标记，按回传样式将该高程带突出为玫红色、更新标题，另存 `outputs/focus.png`。

**工具调用链：** `skill` × 3 → `workspace.discover` × 3 → `gis_metadata_index.query` × 2 → `gis_discover_capabilities` → `map.compliance_check`（首检失败后修复重查） → `gis_discover_capabilities` × 2 → `workspace.reference` × 3 → `map.produce` → `map.compliance_check` → `map.produce`

**适用范围与边界：** 演示规范成图合规检查自愈与点选要素增量改图闭环；批量分幅图册与单文件离线交互 HTML 地图导出同属本业务包。

![点选回传前的罗利样区初版 A4 横版高程图](assets/showcase/18-map-initial.png)

![点击回传 90–100 米高程带并局部改色为玫红后的成图工作台](assets/showcase/02-map-selection.png)

<a id="domain-03"></a>

## 03 · 栅格、地形与静水淹没

**业务包：** `gis-pack-foundation`、`gis-pack-terrain-hydro` · **实测结果：** 水位从 90 米升至 95 米后，连通积水面积从 223.05 公顷增至 285.23 公顷（净增 62.18 公顷），最大水深从 18.25 米升至 23.25 米，且低水位湿区在高水位下全部保持淹没。

**任务提示词：** 在 `inputs/raleigh.tif`（`EPSG:26918`）上，从最低点附近种子 `(169585, 3963205)` 出发做 90 米与 95 米两档八连通静水分析，结果分别存入 `flood90` 与 `flood95`，对比湿像元数、面积、最大水深并注明边界限制。

**工具调用链：** `skill` × 5 → `raster.inspect` → `workspace.discover` → `gis_metadata_index.query` → `raster.band_statistics` → `hydro.flood_scenario` × 2 → `raster.inspect` × 4 → `raster.band_statistics` × 4

**适用范围与边界：** 两档湿区均触及格网边界且具名垂直基准未核实；静水淹没仅作地形初筛，不能替代水动力洪水模拟。

![双水位淹没深度卷帘对比分隔线与像元直方图](assets/showcase/03-flood-swipe.png)

<a id="domain-04"></a>

## 04 · 空间统计与 IDW 交叉验证

**业务包：** `gis-pack-foundation`、`gis-pack-spatial-analytics` · **实测结果：** 反距离加权插值（IDW，幂次 2、半径 4 公里、3–128 邻点、限凸包内）在 50,176 个 10 米网格中有效填充 40,401 个像元。按 560 米空间块做四折留出验证（种子 52），121 个样本中 92 个获得预测，**RMSE = 8.15 米、MAE = 7.01 米**（29 个样本因超出局部凸包或邻域约束未获预测）。

**任务提示词：** 对 `inputs/samples.gpkg` 的 `elev` 字段（`EPSG:26918`，10 米网格、幂次 2、半径 4 公里、3–128 邻点、限凸包内）执行反距离加权插值，并以 560 米空间块（种子 52）做四折交叉验证，输出到 `outputs/idw`，报告覆盖率、RMSE、MAE 与精度局限。

**工具调用链：** `skill` × 4 → `workspace.discover` → `gis_metadata_index.query` → `workspace.discover` → `gis_metadata_index.query` → `gis_ext_gdal_ogr.run` → `spatial.interpolate` → `raster.inspect` → `workspace.discover` → `gis.provenance.query` × 3 → `raster.band_statistics` → `skill`

**适用范围与边界：** 样本取自 DEM 像元中心高程做空间分块交叉验证，不含独立外业实测精度检验。

![空间插值完整中文对话与反距离加权地形栅格预览](assets/showcase/10-spatial-stats-idw.png)

![反距离加权插值栅格与空间分块交叉验证核验细节](assets/showcase/11-spatial-stats-idw-detail.png)

<a id="domain-05"></a>

## 05 · 全模态遥感与工具懒激活

**业务包：** `gis-pack-foundation`、`gis-pack-remote-sensing` · **实测结果：** 通过 `gis_set_active_tools` 动态按需激活延迟加载的植被专题工具（`STAGED` → 工具注入），在奥克兰山地 Landsat 8 影像的 **65,534 个有效像元中识别出 41,956 个**（占比 64.02%）NDVI ≥ 0.5 的植被候选像元。

**任务提示词：** 按需激活植被专题工具，读取 `assets/east-bay.json` 声明的 NDVI 与质量层，以 0.5 作为探索阈值在 `runs/green` 输出植被掩膜，说明激活的工具名称、有效/命中/未评估像元与占比，并指出能否据此直接认定为森林。

**工具调用链：** `skill` × 2 → `workspace.discover` → `gis_discover_capabilities` → `workspace.discover` × 2 → `gis_discover_capabilities` → `gis_metadata_index.query` → `gis_set_active_tools`（`STAGED`） → `gis_ext_gdal_ogr.run` × 2 → `gis_set_active_tools`（`STAGED`） → `raster.forest_mask` → `gis_ext_gdal_ogr.run` → `workspace.discover` → `gis.provenance.query`

**适用范围与边界：** 单期 NDVI 阈值仅反映高绿度植被候选区，不能脱离结构参数或时序特征直接判定为森林。

![两级按需懒激活对话与植被候选掩膜对比预览](assets/showcase/04-vegetation-mask.png)

<a id="domain-06"></a>

## 06 · 三维表面与沙箱 WebGL2 拾取

**业务包：** `gis-pack-foundation`、`gis-pack-3d-pointcloud` · **实测结果：** 将核准的 USGS 3DEP 高程栅格转换为地形 GLB 网格（**50,176 顶点、99,458 三角面**），与摘要记录逐一吻合，并在 `sandbox="allow-scripts"`、`connect-src 'none'` 的离线 WebGL2 查看器中验证旋转前后的地表三维坐标拾取。

**任务提示词：** 将核准的罗利 3DEP 高程网格转换至 `terrain/`，绑定本次生成的 GLB 及其摘要准备离线 WebGL2 查看器于 `runs/viewer`，用核验表列出来源、步幅、顶点数、三角面数、查看器路径与高程基准限制。

**工具调用链：** `skill` × 3 → `workspace.discover` × 2 → `gis_metadata_index.query` → `gis_discover_capabilities` → `workspace.discover` → `workspace.reference` → `gis_discover_capabilities` → `workspace.discover` → `gis.provenance.query` → `workspace.resolve` → `three_d.convert_surface` → `three_d.web.prepare_viewer`

**适用范围与边界：** 离线验证基于 DEM 表面网格与 SwiftShader 软件渲染，不代表物理显卡帧率或海量原始点云渲染吞吐。

![三维表面转换完整中文对话与离线 WebGL2 工作台同屏视图](assets/showcase/19-terrain-webgl2-dialogue.png)

![离线沙箱 WebGL2 地形网格与三维地表坐标拾取细节](assets/showcase/05-terrain-webgl2.png)

<a id="domain-07"></a>

## 07 · 大地测量、GNSS 与控制网平差

**业务包：** `gis-pack-foundation`、`gis-pack-geodesy-survey` · **实测结果：** GNU Gama 2.33 对公开 Stroner A 一维水准网（8 个测站、15 条观测、自由度 8）完成固定基准平差，算出 `51→11→38→51` 带符号环线闭合差为 **+1.4 毫米**。独立加权最小二乘复算的标准差比为 0.684，95% 全局检验通过，最大绝对残差 3.84 毫米。

**任务提示词：** 使用 GNU Gama 对 `assets/stroner-levelling-a.gkf` 做固定基准平差并存至 `runs/leveling`，基于原始观测 `15.4974`、`18.4828`、`33.9788` 米计算 `51→11→38→51` 带符号闭合差，列出点数、观测数、自由度与全局检验结果，并说明能否据此认定外业精度。

**工具调用链：** `workspace.discover` → `skill` × 2 → `survey.adjust_network` → `workspace.discover`

**适用范围与边界：** 采用公开一维水准网样例（`stroner-levelling-a.gkf`）；右侧图表由本次 `adjustment.json` 绘制测站高程与测段残差，不替代 GNSS 定位或外业精度认定。

![GNU Gama 水准控制网平差完整中文对话与测站高程残差图](assets/showcase/12-geodesy-gama-adjustment.png)

![平差输出生成的测站高程与测段残差诊断视图](assets/showcase/13-geodesy-gama-detail.png)

<a id="domain-08"></a>

## 08 · 开源专业桌面引擎集群

**业务包：** `gis-pack-foundation`、`gis-pack-ext-engines` · **实测结果：** GRASS GIS 8.4.1 对 224 × 224 罗利 USGS 3DEP 栅格（`EPSG:26918`）执行 3×3 邻域中值滤波（`r.neighbors`），28,504 个像元发生变化，高程极差缩小 **1.026 米**（均值从 92.8017 变为 92.8066）。独立 3×3 滑动中值复算与全部 **50,176 个输出像元逐一吻合**。

**任务提示词：** 调用 GRASS GIS 对 `inputs/raleigh.tif` 做 3×3 邻域中值滤波并存至 `median`，分别统计原图与结果的第一波段存入 `outputs/`，对比有效数、最小值、最大值和均值，并说明邻域滤波的局限。

**工具调用链：** `skill` × 3 → `gis_discover_capabilities` → `workspace.discover` → `gis_metadata_index.query` → `workspace.discover` × 3 → `raster.band_statistics` → `gis_ext_grass_gis.run` → `raster.band_statistics` → `gis.provenance.query` → `workspace.discover` × 2

**适用范围与边界：** 引擎输出值单位标记为 `UNKNOWN` 且垂直基准未核实；中值滤波会平滑局部地形微起伏与山脊特征。

![GRASS GIS 3×3 中值滤波完整中文对话与原图/结果并排对比](assets/showcase/14-oss-engines-grass-median.png)

![GRASS 中值滤波结果与原始 DEM 高程对比细节](assets/showcase/15-oss-engines-grass-detail.png)

<a id="domain-09"></a>

## 09 · 摄影测量与正射影像质检

**业务包：** `gis-pack-foundation`、`gis-pack-photogrammetry` · **实测结果：** 将两幅已正射定位的博尔德 NAIP 影像在 `EPSG:26913` 1 米网格上镶嵌，有效像元达 **163,840 / 177,408（有效覆盖率 92.35%）**，重叠区 20,480 像元，窗外空白 13,568 像元，**覆盖窗内空洞为 0**。独立按后幅优先重建的四波段 RGBA 结果逐像元一致。

**任务提示词：** 对授权的 `boulder-naip` 影像执行地理配准镶嵌并命名为 `boulder`，检查内部是否存在空洞，列出像元大小、范围尺寸、有效覆盖率与覆盖窗内外空白像元数，并说明这些指标能否判断空三精度。

**工具调用链：** `skill` × 4 → `workspace.discover` → `gis_discover_capabilities` → `workspace.discover` × 2 → `gis_metadata_index.query` × 2 → `gis.provenance.query` → `gis_metadata_index.query` × 2 → `workspace.discover` × 2 → `photo.ortho_process` → `workspace.discover` → `gis.provenance.query` × 2 → `gis_metadata_index.query`

**适用范围与边界：** 输入为已完成正射校正的 NAIP 影像；覆盖完整性核验镶嵌连续性，不能替代 SfM/ODM 空三或相机位姿定位精度评估。

![博尔德 NAIP 正射镶嵌质检完整中文对话与 RGB 镶嵌预览](assets/showcase/16-photogrammetry-ortho-qc.png)

![博尔德 NAIP 1 米正射镶嵌影像高清细节](assets/showcase/17-photogrammetry-ortho-detail.png)

<a id="domain-10"></a>

## 10 · 自由 GeoAI 实验室与 RTX 4060 监控

**业务包：** `gis-pack-foundation`、`gis-pack-geoai-dev` · **实测结果：** 受审 YOLO11n 训练器在 RTX 4060 Laptop（8 GB 显存，软限额护栏）上完成 40 轮训练与 4 次有界只读 AI 巡检（第 21 轮获得最佳切片验证分）。292 个源图检查点的地理回投结果与 GDAL 逆变换最大偏差仅为 **1.07 × 10⁻⁹ 像素**（旋转仿射与非对称填充往返误差 1.54 × 10⁻¹⁰ 像素）。

**诚实的跨域科学边界：** 仅用唐山单景城建影像训练、开罗验证（置信度 0.35 下 `mAP@0.50 = 0.5622`）的模型，零样本迁移至加拿大林地郊区里戈留出景时，整景检测精度降至 **`mAP@0.50 = 0.0138`**（122 栋参考建筑中命中 4 栋、误检 16 个、漏检 118 栋，4 对匹配中心误差 P95 为 16.09 像素）。独立 CPU ONNX 评测准确捕获了这一域偏移失败并阻断业务交付。影像与标注来自 [Geoalert Satellite Buildings Benchmark](https://huggingface.co/datasets/Geoalert/Geoalert_satellite_buildings)（2026，Apache-2.0）。

![RTX 4060 40 轮训练损失、切片验证得分与四次有界 AI 巡检面板](assets/showcase/06-training-monitor.png)

![里戈留出景四处局部视图中黄色虚线预测框与青色参考轮廓的地理回投对比](assets/showcase/07-building-footprints.png)

<a id="domain-11"></a>

## 11 · 跨平台桌面启动器与 Windows 10 真机

**业务包：** 桌面与命令行启动器（`apps/gis-launcher-desktop/`、`packages/gis/launcher-core/`）+ Linux `L1_BWRAP` / `L1_OCI` 与 Windows 10 `L1_OCI` · **实测结果：** Linux 与 Windows 10 原生 Tauri v2 启动器均支持多实例隔离、Ed25519 签名业务包组合、`gis-doctor` 体检与宿主独占 WAL 用量账本。在 Windows 10 `L1_OCI` 模式下，50 米缓冲洪泛叠加命中 **230 个入口中的 43 个、形成 56 对相交**，产出经物理读回核验的 498,398 字节 GeoPackage 与 501,016 字节混合 ZIP。

**Windows 10 端到端提示词：** 严格串行调用 `vector.buffer`（50 米缓冲）、`spatial.relate`（与 `flood.gpkg` 相交计数）、`map.produce`（v1 版式叠加缓冲区与栅格化洪泛底图）与 `gis.delivery.export`（`bundle-mixed-v1` → `mixed.zip`），汇总入口总数、命中数、相交配对数与样区适用边界。

**工具调用链：** `skill` × 4 → `vector.buffer` → `spatial.relate` → `map.produce` → `gis.delivery.export`

**适用范围与边界：** Windows 10 示例使用原生桌面启动器和 Windows 凭据管理器。工作台使用已配置的 Linux OCI 环境。请确认您的部署具备相应的容器和引擎环境。

![Linux 桌面启动器主界面：多实例管理、宿主体检与共享用量](assets/showcase/08-launcher.png)

![Linux 桌面启动器均衡业务包选择视图](assets/showcase/20-launcher-packs.png)

![Windows 10 原生 Tauri v2 桌面启动器主界面实拍](assets/showcase/21-win10-launcher-main.png)

![Windows 10 原生 Tauri v2 桌面启动器业务包拼装界面实拍](assets/showcase/22-win10-launcher-packs.png)

![Windows 10 OCI 工作台实拍：50 米地铁入口缓冲区、洪泛面与联动属性表](assets/showcase/09-windows-workbench.png)
