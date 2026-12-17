# Master GIS Harness

[English](README.md) | 中文

[快速开始](#run) · [选择配置](#choose-a-profile) · [实战展示](#live-showcase) · [V5 实测](#validation) · [架构](#why-this-architecture) · [验证边界](#verification-status-and-boundaries) · [仓库目录](#repository-layout) · [许可证](#license)

**Master GIS Harness** 是面向 GIS、遥感与测绘的开源工作台。智能体调用本地工具完成分析，你可以在离线二维地图或三维地形上查看结果，并用 SHA-256 收据核对产物文件。

把大量脚本贴进提示词会挤占模型上下文，却无法保证数据正确。缓冲距离的单位可能悄然从米变成度，外观合理的地图也可能来自未经核验的文件。权限过大的脚本还可能读取宿主机文件。

**5 套任务配置**（Profile）从 **108 项规范 GIS 插件**和 **22 份轻量 `SKILL.md` 作业指南**中按需选用工具与流程。`.dspack` v3 整合包支持离线复装。工作台会拒绝叠加坐标参考系（CRS）未知的图层。[V5 实测](#validation) 同时使用 `bwrap` 隔离进程、用 `fs-sandbox` 限制读取范围。

> **[安全说明](SAFETY.zh.md)** · 本项目处于实验阶段，可以执行命令。请使用可丢弃的环境和数据副本。常规启动不会自动启用 V5 实测的隔离环境或逐请求账本。

<a id="live-showcase"></a>

## 实战展示

这五张 **2112×1550** 截图均来自第二轮（Wave 2）同一构建版本（`ge613e09ae0`）。每场回答结束后，Playwright 在原工作台上操作并截图。图中保留了模型报错，也展示了操作人员可以核对的结果。

### 第 1 场 · 地图选中了哪个地铁出入口？

![洪泛图层与属性表同步选中 Canal St 的 28 号要素](docs/assets/showcase/01-nyc-flood-core.png)

地图与属性表都选中了 Canal St 的 28 号要素（`source_fid` 为 381）。恢复会话通过了文件核验，回答因 `MALFORMED_RESPONSE` 中止。

地铁出入口来自 MTA（2024）。洪泛区来自 NYC DOT / NYC Open Data，采用 FEMA 2015 Preliminary FIRM，仅供初步筛查，不作担保。归档图层未单列展示许可。本图无法判定具体房产的洪水风险。

### 第 7 场 · 哪些地方坡度变化明显？

![罗利坡度图采用第 2 至 98 百分位拉伸，旁边显示 32 组直方图](docs/assets/showcase/02-raleigh-slope.png)

拉伸让局部坡度变化更醒目。独立校验程序用 3×3 Horn 算子分别复算坡度和坡向。第 7、9、11 场共用 USGS 3DEP 公有领域数据中的罗利 224×224 高程网格。美国本土（CONUS）服务规范注明 NAVD88 高程、单位为米。GeoTIFF 文件头缺少垂直 CRS 和波段单位标签。

### 第 5 场 · 两期湖区影像有何差异？

![卷帘对比福尔斯湖两期 NDWI 栅格，旁边显示直方图](docs/assets/showcase/03-sentinel2-ndwi-swipe.png)

图中使用经处理的 Copernicus Sentinel-2 数据（2024）。两期共有 63,969 个有效像元。McFeeters 归一化差异水体指数（NDWI）、面积加权统计和卷帘均通过核验。回答因 `max-tokens` 截断。单凭指数差异无法认定水域面积发生了变化。

### 第 11 场 · 查看器能在网格上定位选点吗？

![罗利离线地形网格、已核验的收据和选点 XYZ 坐标](docs/assets/showcase/04-3dep-3d-sandbox.png)

第 10 场生成 GLB，第 11 场按其确切 SHA-256 单独授权。WebGL2 查看器核验收据后离线渲染。独立核验确认选点落在 Z 轴向上的网格上。

### 第 9 场 · 交付检查覆盖了什么？

![罗利高程专题图带图例、比例尺和指北针，左侧列出交付步骤](docs/assets/showcase/05-raleigh-map-delivery.png)

导出后预览持续可见。校验程序重新打开 PNG 和 ZIP。技术合规 **PASS** 仅覆盖受测规则，法律状态与科学有效性仍为 **UNKNOWN**。

<a id="validation"></a>

## V5 真实 API 实测

2026-12-17，第一轮（Wave 1）在未修改的基线版本（`ga9b2bff635`）执行 **17+1-3-5-0** 方案。17 场使用原厂配置（14 场 `A`，3 场 `A*` 按声明授权），1 场最小扩展（`B`，仅第 10 场增加 `surfaces`），覆盖 3 组公开数据、5 张全新实拍图，合成业务数据为零。全程保留原厂护栏上限。

18 个计分场次中，**17 场实际向 `deepseek-flash` 提交请求**。第 11 场在提交前因查看器注册失败而受阻。第 15 场使用两个会话，主样本合计提交 18 个会话。第 2、17 场首次中断，重启结果未补入基线成绩。

<a id="scorecard"></a>

### 哪些检查通过了？

冻结的独立校验程序（Oracle）检查文件、计算结果或预期拒绝。端到端通过还要求回答正确完整，并通过适用的收据与界面检查。人工交互不计作模型能力。

| 检查 | 第一轮全部 18 场 | 第一轮同一组 9 场 | 第二轮同一组 9 场 |
|---|---:|---:|---:|
| 冻结 Oracle | 12/18 | 6/9 | 首次付费 7/9，归档 8/9 |
| 端到端 | 6/18 | 2/9 | 6/9 |

第二轮在 `ge613e09ae0` 复测第 1、2、3、5、7、9、10、11、14 场。第 2、7、9、10、11、14 场端到端通过。第 1 场首次中断未导出会话，恢复后增加一次 Oracle 通过记录。第 1、5 场均未完成回答。

**第 3 场仍为 BLOCKED。** 两次输出均为 `HASH_MATCH`，230 个要素与 PROJ 复算结果的最大误差均为 0 m。冻结 Oracle 第 1207 行选取最后一次目录发现结果，两次分别指向输出目录和工作区根目录。输入核验仍未获准或不可用，两次均未计为通过。

### 集中修复解决了什么问题？

归因分为计划或夹具错误（6 项）、宿主环境缺口（10 项）、预期拒绝（8 项）和产品缺陷（7 项）。一个 D00 批次处理 6 个 P1 根因，其中 5 个通过针对性核验。另有 1 个 P2 面积精度问题未纳入本批次。

| 插件 | 核验内容 |
|---|---|
| `gis-vector-spatial-join`、GIS 证据查询插件 | 保留交付所需的生产者标识，核验 `vector.reproject` 记录的输出路径。第 3 场仍未关闭。 |
| `gis-stat-interpolation` | 向模型返回 IDW 分折与汇总误差。 |
| `gis-3d-web`、`gis-bundle-manifest`、`gis-data-preview` | 正确处理网格轴向，隔离查看器服务，保持静态预览可见。 |

增量 Gate 0 未新增失败命令或严格重复代码。全仓 Gate 0 仍为 **RED**，其中插件 README 新增 4 条换行诊断。

### 护栏、耗时和费用

第 15 场只计一次。正向分页通过 **1/1**，预期拒绝单独计分，通过 **5/5**，覆盖过期或越界分页、超限高程网格、缺失 CRS、截断 PNG 和沙箱越界读取。

第 16–18 场在独立空工作区重复纽约任务。归档样本含第 17 场重启，从代理启动到关闭分别耗时 **209.21、366.61、158.44 秒**（均值 244.75 秒，样本标准差 108.54 秒，极差 208.18 秒）。首次请求的上游 SSE 首事件分别用时 372、410、621 毫秒，事件可能早于正文。仅采样 CLI 进程的常驻内存（RSS），每 5 秒及启停时采样，峰值为 361,300–365,056 KiB。服务端缓存不受控，三次观测仅作描述。

真实 Cordis Loader 第一轮注册通过 6/7 组配置，修复查看器后第二轮通过 **7/7**。Bash、Python、原生文件访问和 GIS 后端四通道隔离通过 **28/28**。仅外置代理持有密钥，证据扫描发现 **0 处凭据匹配**。

两轮期间账户余额从 **¥83.93 → ¥81.27**。519 次请求中，515 次已结算，按峰值费率估算为 ¥5.608123。另有 4 笔未结预留合计 ¥6.304296。账户变动包含阶段间活动，无法据此单独确定基准实际扣款。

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

收据将文件关联到具体操作，独立复算核验指定数值。两者均无法证明科学结论成立、满足法定审批要求或适用于安全关键决策。以下各项的测试数据和环境不同，V5 真实模型场次仅按[成绩单](#scorecard)统计。

<details>
<summary>展开查看十个维度的验证范围与限制</summary>

| 维度 | 已有证据 | 适用限制 |
|---|---|---|
| 1. 安装与构建 | Fedora 43 x86_64 在预装依赖、已有包缓存和空家目录下完成 Web 冒烟测试 | V4 冒烟测试限定了冻结安装范围，跳过 Desktop。该修订的全工作区安装遇到锁文件冲突。 |
| 2. 插件与工作流 | E1–E5 覆盖洪泛筛查、地形、NDVI、GLB、QGIS 3.44.12 和 Playwright | 实测样本未覆盖全部 108 项插件。V5 抽测了插值和离线三维，未覆盖完整路网或服务流程。 |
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
