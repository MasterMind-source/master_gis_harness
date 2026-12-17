# Master GIS Harness

[English](README.md) | 中文

[快速开始](#run) · [选择配置](#choose-a-profile) · [实战展示](#live-showcase) · [V4 实测](#validation) · [架构](#why-this-architecture) · [验证边界](#verification-status-and-boundaries) · [仓库目录](#repository-layout) · [许可证](#license)

**Master GIS Harness** 是面向 GIS、遥感与测绘的开源工作台。智能体调用本地工具完成分析，你可以在离线二维地图或三维地形上查看结果，并用 SHA-256 收据核对产物文件。

把大量脚本贴进提示词会挤占模型上下文，却无法保证数据正确。缓冲距离的单位可能悄然从米变成度，外观合理的地图也可能来自未经核验的文件。权限过大的脚本还可能读取宿主机文件。

**5 套任务配置**（Profile）从 **108 项规范 GIS 插件**和 **22 份轻量 `SKILL.md` 作业指南**中按需选用工具与流程。`.dspack` v3 整合包支持离线复装。工作台会拒绝叠加坐标参考系（CRS）未知的图层。[V4 实测](#validation) 同时使用 `bwrap` 隔离进程、用 `fs-sandbox` 限制读取范围。

> **[安全说明](SAFETY.zh.md)** · 本项目处于实验阶段，可以执行命令。请使用可丢弃的环境和数据副本。常规启动不会自动启用 V4 实测的隔离环境或费用上限。

![纽约洪泛筛查结果与投影地图并排显示，地图选中了 34 号地铁出入口](docs/assets/showcase/00-workbench-hero.png)

*在 `gis-core` 中选中属性表的一行，即可在地图上定位同一要素。图中 FID 34 对应 W 8 St–NY Aquarium。*

<a id="live-showcase"></a>

## 实战展示

以下截图来自本地 `dsh` 工作台，记录了 `deepseek-flash` 在 Chromium 中处理公开数据的过程。这四组案例与 [V4 六场实测](#scorecard) 分开统计。

### 1. 纽约地铁洪泛筛查 · `gis-core`

![纽约 GeoPackage 图层和高亮 FID 34 的属性表](docs/assets/showcase/01-nyc-flood-core.png)

- **任务** · 纽约 MTA 的 2,120 个地铁出入口中，有多少与 PFIRM 洪泛区相交，或位于距洪泛区 25 m、50 m 的范围内？
- **工具链** · 预处理时修复洪泛区面并投影，再用 `vector.reproject`、`vector.buffer` 和 `vector.overlay.intersection` 在 `EPSG:26918` 下分批计算。
- **读回核验** · 独立读取 GeoPackage，直接相交、25 m 内、50 m 内分别涉及 **106 / 134 / 164 个出入口**，覆盖 **30 / 36 / 50 个车站综合体**。各档均为累计数。

### 2. 罗利地形与淹没分析 · `gis-terrain-hydro`

![罗利坡度栅格采用第 2 至 98 百分位拉伸，右侧显示 32 组直方图](docs/assets/showcase/02-raleigh-terrain-hydro.png)

- **任务** · 用 224 × 224 的 USGS 3DEP 数字高程模型（DEM）计算坡度和坡向，对比两种静水位情景并交付专题图。
- **工具链** · 依次使用 `terrain.derive`、基于 GRASS 的 `hydro.flood_scenario`、基于 PySheds 的 `hydro.watershed` 和 `map.produce`。整幅 D8 汇流返回 `UNRESOLVED_FLOW`，流域提取改用 48 × 48 子窗。
- **读回核验** · 49,284 个有效像元的平均坡度为 **4.4397°**。静水位 **90 m** 和 **95 m** 对应的淹没面积分别为 **2.2305 km²** 和 **2.8523 km²**。子窗内流域面积为 82,200 m²，产物包括坡度 GeoTIFF、PNG 和 ZIP。

### 3. 福尔斯湖植被变化 · `gis-remote-sensing`

![用卷帘和直方图对比两期 Sentinel-2 NDVI 影像](docs/assets/showcase/03-sentinel2-ndvi-swipe.png)

- **任务** · 对比 2024-02-19 和 2024-08-27 两期 Sentinel-2 L2A 影像的归一化植被指数（NDVI）。
- **工具链** · 应用场景分类掩膜，用 `raster.spectral_index` 计算指数，核准产物哈希后执行 `raster.change_detect`，再用卷帘对比两期影像。
- **读回核验** · 65,529 个共同有效像元的平均 ΔNDVI 为 **+0.17378**，其中增加 49,058 个（≥ +0.05）、稳定 10,600 个、减少 5,871 个。本次敏感性试验使用缩放系数 `0.0001` 和偏移量 `0`，源 STAC 元数据标注的偏移量为 `−0.1`。

### 4. 离线三维地形 · `gis-3d-survey`

![沙箱内的 WebGL2 查看器展示罗利地形网格及其地理定位收据](docs/assets/showcase/04-3dep-3d-sandbox.png)

- **任务** · 将罗利 DEM 转为不超过 4 MiB 的静态 GLB，离线检查空间位置和几何结构。
- **工具链** · 用 `three_d.convert_surface` 生成网格，核准该 GLB 的 SHA-256，再由 `three_d.web.prepare_viewer` 准备场景。
- **读回核验** · **1.71 MiB** 的网格在 `LOCAL:raleigh` 局部坐标系中包含 50,176 个顶点和 99,458 个三角面。隔离查看器显示 `Receipt VERIFIED`，断网状态下成功渲染。

<a id="validation"></a>

## 受控实测方法、过程与结果

2026-12-17 的 V4 实测使用冻结的公开数据，将 `deepseek-flash` 的推理强度设为 high。严格验收要求工具调用零错误。**6 场中有 5 场通过**，第 5 场有两次调用被拒，因此严格总评为 **FAIL**。最终文件的独立核验通过 **6/6**。

### 四步验证流程

1. **隔离整场运行。** 外层 `bwrap` 将 `dsh` Web 宿主和 Playwright 浏览器置于同一个仅开放回环的网络命名空间，使用私有 `HOME`、`/tmp`、PID 命名空间和 `/proc`。[`fs-sandbox`](packages/fs/fs-sandbox/src/index.ts) 将原生文件工具的读取路径规范化后限定在 `/work` 和 `/inputs`。Bash、Python、原生文件工具、GIS 后端合计通过 **28/28** 项检查。四个通道均可读取工作区和只读输入，对宿主机家目录、历史场次、同级场次、凭据和评分器的读取探测均被拦截。
2. **隔离密钥并限制费用。** 真实 API 密钥仅在沙箱外部的代理内存中使用。每场通过一个 Unix 域套接字和 `socat` 回环桥接转发。代理每次只允许一个在途请求，发送前按最高可能费用预扣，未结算时保留预扣，重试另计。所有场次共用 **¥12.00** 硬上限。预算熔断、故障和并发离线测试通过 **9/9**，会话扫描检出 **0** 处凭据泄漏。
3. **只统计可核验的复用。** 工具调用成功后，还须依据不可变版本清单核对四项条件，即先发布后消费、明确标为输入、版本与 SHA-256 摘要一致、消费前再次校验。确定性离线回放通过 **38/38**，误命中 **0** 次。篡改测试隔离了受影响版本及其全部下游依赖，独立分支仍可复用。变化监测技能静态审计发现 **0** 处测试值硬编码，检出 **12/12** 个反例探针。
4. **独立读回每场产物。** 独立 Python 校验程序（Oracle）在 GIS 插件外运行，用 GDAL 复算栅格、用 OGR 核对矢量几何，并独立实现 Horn 地形算法。任何工具错误都会使该场严格验收失败，即使最终产物通过了独立核验。

<a id="scorecard"></a>

### `deepseek-flash` 六场成绩单

代理结算 **¥0.832497**，服务端延迟对账后余额由 ¥84.76 降至 ¥83.93，实际扣款 **¥0.83**，均为人民币。每场从提交首条提示计时至末轮结束，排除准备、场间等待和结算时间。总耗时按未舍入的毫秒数汇总。

| 场次 | API 请求 | Token 数 | 耗时 | 费用（人民币） | 严格验收 | Oracle |
|---|---:|---:|---:|---:|:---:|:---:|
| 1 · E0 对照 | 21 | 615,915 | 67.9 s | ¥0.186848 | PASS | PASS |
| 2 · E2 复用 | 16 | 452,410 | 51.8 s | ¥0.144616 | PASS | PASS |
| 3 · Wilson | 24 | 643,015 | 104.3 s | ¥0.166629 | PASS | PASS |
| 4 · Córdoba | 14 | 354,471 | 45.3 s | ¥0.124744 | PASS | PASS |
| 5 · W2 + W6 | 28 | 746,878 | 73.1 s | ¥0.188510 | **FAIL** | PASS |
| 6 · W3 | 5 | 44,461 | 8.8 s | ¥0.021150 | PASS | PASS |
| **合计** | **108** | **2,857,150** | **351.14 s** | **¥0.832497** | **5/6** | **6/6** |

### 独立复算结果

**第 1–2 场 · 清单复用。** 两组在同一块 512 × 512 的 Wilson 子区使用相同的两轮提示。第一轮计算 NDVI 差值，第二轮沿用差值影像，改用另一组分类阈值复核。两组均保留文件和上下文，只有 `reuseEnabled` 不同。GDAL 在 261,424 个共同有效像元上确认差值与分类结果完全一致。发布数按各快照中可用的版本累加，同一版本可能重复计入。**仅有一对观测，无法推断统计显著性、稳定提速或节费。**

| 场次 | `publish` | `read` | `revalidate` | `reuse_hit` | `false_reuse_hits` |
|---|---:|---:|---:|---:|---:|
| E0 | 11 | 0 | 0 | 0 | 0 |
| E2 | 19 | 4 | 1 | 1 | 0 |

**第 3 场 · 美国北卡罗来纳州 Wilson 回归。** 分别计算 2024-02-19 与 2024-08-27 的 Sentinel-2 NDVI，单期逐像元误差均为零。用后期减前期，以 −0.1 和 +0.1 分级，得到**减少 63,709、稳定 539,445、增加 1,720,458 个像元**。合计 2,323,612 个共同有效像元（232,361,200 m²）。`east`、`rim`、`west` 三个分区串行分批处理，结果均与独立复算一致。

**第 4 场 · 西班牙科尔多瓦留出集盲测。** 采用 2025-02-04 和 2025-07-21 的 Sentinel-2B L2A 影像，网格为 1,536 × 1,536，分辨率 10 m（`EPSG:32630`）。两期 NDVI、差值、掩膜和分类与 GDAL 独立复算结果均为**零偏差**。共同有效像元为 2,333,359 个（233,335,900 m²）。两期对比仅描述季节变化。

**第 5 场 · Natural Earth 矢量清洗与交付（W2 + W6）。** 26 次工具调用中有两次被拒，均计入**严格 FAIL**。导出工具拒绝了不合法的导出名 `outputs/delivery.zip`，随后 `fs-sandbox` 拦截了原生文件工具越过读取根目录访问实现文件的请求。Shell 仍能看到 `bwrap` 内的只读运行时。

智能体在同一会话内沿用生产者调用 ID，改用 `delivery.zip` 导出成功。独立流式解压核对了 GeoPackage 的 SHA-256，OGR 读回 **14,240 个有效面**，几何字节（WKB）完全一致。**Oracle PASS** 仅覆盖同一会话内的 `single-v1` 矢量交付。跨会话导入收据和跨批次多模态交付仍未验证。

**第 6 场 · 罗利 USGS 3DEP 地形（W3）。** 独立实现的 Horn 算法以 3 × 3 邻域复算 96 × 96 DEM 的坡度和坡向。两项输出各有 **8,836 个有效像元**，掩膜均与复算一致。坡向误差按最短圆弧计算。

| 指标 | 平均绝对误差（MAE） | 均方根误差（RMSE） | 最大绝对误差 |
|---|---:|---:|---:|
| 坡度 | 0.00001052° | 0.00001325° | 0.00005861° |
| 坡向 | 0.00052116° | 0.00163780° | 0.06490221° |

*包含经修改的 2024 年和 2025 年哥白尼哨兵数据（Contains modified Copernicus Sentinel data 2024 and 2025）。*

### 合并主线的工程加固与核验

以下包级检查与构建单独记录，和模型实测分开计分。

| 包 | 核验内容 | 通过数 |
|---|---|---:|
| `fs-sandbox` | 通过 `DSH_FS_READ_ROOTS` 限定规范化读取路径 | 35/35 |
| [`llm-deepseek`](packages/llm/llm-deepseek/src/tool-names.ts) | 对含点号或非 ASCII 字符的工具 ID 进行可逆 API 名称映射 | 724/724 |
| `gis-data-workspace` | 按目录版本流式分页，前瞻一项，偏移量上限 1,000,000 | 11/11 |
| `gis-hydro-flood` | DEM 上限 65,536 像元、GRASS 静水淹没及 GDAL 读回 | 27/27 |
| `gis-map-compliance` | PNG 数据块、CRC 校验和、模式版本及规则数值边界 | 61/61 |

合并验证通过 `typecheck` **5/5**、`build:artifacts` **8/8** 和 `build:check` **2/2**。V4 的 Gate 0 审计相对增量基线**新增失败 0 项，新增严格重复代码 0 组**。**全仓 Gate 0 仍为 RED**，4 项通过、8 项失败，失败项包括文档同步与重复代码检查。历史 lint 和重复代码问题仍未清零。

<a id="choose-a-profile"></a>

## 选择任务配置

处理矢量数据可以从 `gis-core` 开始。每套[任务配置](packages/gis/bundle-manifest/profiles.json)分别选择插件，向模型开放的技能不超过 10 项。在无图形界面的主机上，启动时追加 `--no-open`。

| Profile | 任务 | 源码启动命令 | 典型产物 |
|---|---|---|---|
| `gis-core` | 矢量重投影、缓冲、空间连接、拓扑修复 | `pnpm dsh --profile gis-core` | GeoPackage 与地图联动选中 |
| `gis-terrain-hydro` | 地形、淹没与流域分析 | `pnpm dsh --profile gis-terrain-hydro` | 坡度和水深 GeoTIFF、专题图 |
| `gis-remote-sensing` | 多光谱影像对比 | `pnpm dsh --profile gis-remote-sensing` | NDVI、变化分类图与卷帘视图 |
| `gis-3d-survey` | 地形转换与三维检查 | `pnpm dsh --profile gis-3d-survey` | GLB、地理定位收据与离线查看器 |
| `gis-dev-authoring` | 编写插件、技能与整合包 | `pnpm dsh --profile gis-dev-authoring` | 插件清单、`SKILL.md` 和打包配置 |

[5 套 `.dspack` v3 整合包](scripts/gis-pack/business.py)包括前四套配置各自的独立包，以及合并四者的 `gis-pack-workbench-all`。开发配置从源码启动。

<a id="run"></a>

## 快速开始

请在 Linux x86_64 主机上进入仓库根目录执行命令。[环境规格](scripts/gis-doctor/env-spec.json)列出各套配置的必需和可选检查项。具体工具还可能需要额外的库或数据。

### 系统依赖

| 范围 | 依赖 | 用途与要求 |
|---|---|---|
| 源码构建 | Node.js ≥ 24.9.0、`pnpm@11.28.5` | 安装依赖并构建工作区 |
| Linux 隔离 | Bubblewrap（`bwrap`）、用户命名空间、`/proc`、`prlimit`、libseccomp | 隔离工作进程，支持需要过滤系统调用的后端 |
| 本地 GIS | Python 3、GDAL/OGR Python 绑定、含 `proj.db` 的 PROJ、NumPy、Pillow | 栅格与矢量读写、坐标转换、数组及图像处理 |
| QGIS 与制图 | `qgis_process` 或 `qgis`、PyQGIS（`qgis.core`）、fontTools、中日韩字体 | 核心、地形和开发配置要求安装 QGIS。制图时还须核对 Python 绑定和字体。 |
| 水文 | GRASS GIS、PySheds 0.5 | 地形配置要求 GRASS，流域工具还需要 PySheds。 |
| 专业工具 | PDAL、GNU Gama、SciPy、Matplotlib | 分别用于点云处理、测量平差、数值计算和绘图 |

<a id="run-from-source"></a>

### 四步从源码启动

1. **安装并构建。** 使用仓库提交的锁文件。离线安装还需要预先填充 pnpm 缓存。

   ```sh
   pnpm install --frozen-lockfile && pnpm run build
   ```

2. **检查主机环境。** 确认所选配置显示 `ready`，缺少必需依赖时先补齐再启动。可选项的 `warn` 提示可能仅影响对应工具，整套配置仍可就绪。路径设置见 [GIS 环境诊断](scripts/gis-doctor/README.zh.md)。

   ```sh
   node scripts/gis-doctor/cli.mjs --profile all --human
   ```

3. **启动工作台。** 建议将 `GIS_WORKSPACE_ROOT` 设为专用数据目录的规范化绝对路径。默认使用启动目录。启动所选配置后，打开 `dsh` 输出的本地地址。

   ```sh
   pnpm dsh --profile gis-core
   ```

4. **选择工作区与模型。** 在 [Web 界面](docs/user/guide/index.zh.md)选择同一目录，通过**设置 → 模型**配置服务提供方。请勿将密钥提交到 Git。可用数据副本尝试第一个任务：“列出各图层，报告每层的坐标系和单位，保持文件不变。”调用托管模型需要联网，可能产生费用。

<a id="why-this-architecture"></a>

## 架构

[配置编译器](packages/gis/bundle-manifest/compile.mjs)选择 Cordis 插件和技能。智能体通过只读工具 `gis_discover_capabilities` 查找可用操作，`agent/pre-step` 在每步执行前提供任务上下文。工作台按要素 ID 联动地图与属性表，核对收据哈希后再将产物标记为已验证。

```mermaid
flowchart TB
  User["User / agent session"] --> Host["DSH host + Cordis"]
  Host --> Profile["Task profile"]
  Profile --> Skills["Skill playbooks and discovery"]
  Profile --> Plugins["Selected GIS plugins"]
  Plugins --> Workers["Isolated local workers"]
  Workers --> Engines["GDAL / OGR, PROJ, QGIS, GRASS and other engines"]
  Host --> MCP["MCP policy checks"]
  MCP --> Desktop["QGIS Desktop"]
  Plugins --> Files["Workspace files + SHA-256 receipts"]
  Files --> Views["Offline 2D map, raster comparison and sandboxed 3D"]
```

MCP 客户端在注册前核对连接器模式与白名单。同一任务只能选用原生 QGIS Processing 或 QGIS Desktop 连接器中的一种。三维查看器在设置了 `connect-src 'none'` 的沙箱框架内运行。

<a id="verification-status-and-boundaries"></a>

## 验证状态与边界

收据将文件关联到具体操作，独立复算核验指定数值。两者均无法证明科学结论成立、满足法定审批要求或适用于安全关键决策。以下各项的测试数据和环境不同，V4 真实模型场次仅按[成绩单](#scorecard)统计。

<details>
<summary>展开查看十个维度的验证范围与限制</summary>

| 维度 | 已有证据 | 适用限制 |
|---|---|---|
| 1. 安装与构建 | Fedora 43 x86_64 在预装依赖、已有包缓存和空家目录下完成 Web 冒烟测试 | V4 冒烟测试限定了冻结安装范围，跳过 Desktop。该修订的全工作区安装遇到锁文件冲突。 |
| 2. 插件与工作流 | E1–E5 覆盖洪泛筛查、地形、NDVI、GLB、QGIS 3.44.12 和 Playwright | 实测样本未覆盖全部 108 项插件。W4 路网与插值、W5 三维与服务仅沿用 V3 证据。 |
| 3. 技能与整合包 | 静态检查 22/22，技能离线加载通过，5 个包在空缓存、空 `DSH_HOME` 和 `bwrap --unshare-net` 下完成复装 | 成对技能盲评需要模型服务。 |
| 4. 跨插件数据 | D01–D07 独立检查通过 51/51，D01、D04、D05、D06 通过本地运行验证 | D03 需要调用方执行连接。D02、D07 因缺少离线 wheel 仅部分验证。 |
| 5. R05 精度 | 配准、Sentinel-2 解码与 NDVI、D8、RINEX 文件头与时间、合成 LAS 滤波为 `PARTIAL_SCOPE_PASS` | 未覆盖大气反演和完整 GNSS 解算。 |
| 6. 云连接器 | Earth Engine 和 OGC Processes 已做离线打包与检查 | 暂缓真实云账号联调。 |
| 7. GPU 后端 | RTX 4060 8 GB 显存限制及拒绝与清理测试 9/9 | COLMAP、ODM、遥感 GeoAI 仍需准入的 CUDA 产物和真机数值与显存测试。 |
| 8. 平台 | Linux 静态清单列出原生 106 项、仅远端 2 项 | macOS 和 Windows 各有原生 12 项、容器或远端 96 项。两者均仅做静态审计。 |
| 9. 分发 | 分别核验上游 DSH 的 3 个纯宿主包、GIS 分支的 5 个整合包，以及 `.dspack` v3 / manifest v5 的本地往返与迁移 | 外置 HDSL / PackForge 命令行工具集成仍待验证。 |
| 10. 科学复核 | 缺少证据时状态为 `UNKNOWN` | 测绘与遥感决策仍需外业控制和专业复核。 |

</details>

<a id="repository-layout"></a>

## 仓库目录

| 路径 | 用途 |
|---|---|
| `packages/gis/` | GIS 插件、工作台扩展与共享运行时辅助包 |
| `packages/bundle/gis-*/` | 生成的任务配置和 Cordis 配置 |
| `skills/`、`packages/skill/skill-gis-bundled/` | 作业指南及其加载器 |
| `packages/mcp/` | 连接器策略与 QGIS Desktop 集成 |
| `packages/core/`、`packages/host/`、`packages/client/`、`apps/` | 智能体运行时、宿主、客户端与启动入口 |
| `deploy/` | Conda、Pixi 和 OCI 运行时规格 |
| `scripts/gis-*/` | 环境检查、[业务回归](scripts/gis-regression/README.zh.md)、整合包测试与基准测试 |
| `docs/assets/showcase/` | 五张工作台实测截图 |

## 开发与贡献

请参阅[开发指南](docs/development.zh.md)、[架构文档](docs/architecture.zh.md)、[贡献指南](CONTRIBUTING.zh.md)和[智能体工作说明](AGENTS.md)。

## 致谢

Master GIS Harness 基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh-v0.2.2-rc.1`）和 [Cordis](https://github.com/cordiverse/cordis) 构建。感谢上游维护者和各开源地理空间引擎的社区。

<a id="license"></a>

## 许可证

[MIT](LICENSE) · [第三方许可声明](THIRD_PARTY_NOTICES.md)
