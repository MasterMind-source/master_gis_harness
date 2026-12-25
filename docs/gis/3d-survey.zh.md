---
description: "处理激光点云、在 WebGL2 三维地形网格上拾取坐标、检查航测影像，并核验水准平差、导线闭合与 GNSS 定位成果。"
---

# 三维点云与大地测量

[English](3d-survey.md) | 中文

<a id="what-problems-it-solves"></a>

本手册对应**能力体系 2（三维与测绘算子）**与**能力体系 5（主流开源地学引擎）**：覆盖 LiDAR/LAZ 检查与 DSM 生成、WebGL2 三维选点、航测检查与重建（COLMAP / OpenDroneMap）、水准平差（GNU Gama）、导线闭合及 GNSS 定位（GeoRinex / RTKLIB）。

**目录**

- [前提与整合包](#prepare-data-and-activate-capabilities)
- [激光点云与三维地形预览](#ask-the-ai-directly)
- [航测影像检查与重建](#aerial-imagery-reconstruction)
- [控制网平差与 GNSS 定位](#control-network-and-gnss)
- [成果核验](#verify-deliverables-and-scientific-limits)
- [故障排查](#recover-from-common-errors)
- [运行边界](#honest-boundaries-and-advanced-tips)

<a id="prepare-data-and-activate-capabilities"></a>

## 前提与整合包

将源文件复制到已授权工作区，记录水平 CRS、高程单位与垂直基准。由操作员核验整合包、登记输入并批准输出目录。[整合包选择](operations.zh.md#activate-domain-tools)

| 任务 | 签名整合包与示例输入 |
| --- | --- |
| 点云检查与三维预览 | `gis-pack-3d-pointcloud.dspack` + 兼容 PDAL — USGS 3DEP 纽约 LAZ 与未压缩 LAS 1.2（点格式 1）子集、米制投影 DSM 格网及 WebGL2 浏览器。 |
| 水准平差与导线闭合 | `gis-pack-geodesy-survey.dspack` + 固定版本 GNU Gama — Stroner 一维水准（固定基准点、权重与容差）及四边 Jezerka 二维导线闭合。 |
| GNSS 质检与独立定位 | `gis-pack-geodesy-survey.dspack` + 固定 GeoRinex（约克站 RINEX 2.11）与 RTKLIB `rnx2rtkp`（日本 GSI 0759 RINEX 2.10 观测与星历对）。 |
| 航测影像与重建 | `gis-pack-photogrammetry.dspack` — OpenDroneMap 公开的三张 Aukerman 原始 JPEG（保留 EXIF）；重建前先确认引擎可用。 |

启动器场景快捷组合：`gis-pack-scenario-survey-model.dspack` 组合点云与大地测量整合包；`gis-pack-scenario-aerial-reconstruction.dspack` 组合摄影测量与点云整合包。

<a id="ask-the-ai-directly"></a>

<a id="use-the-workbench-and-confirm-the-selection"></a>

## 激光点云与三维地形预览

1. **LAZ/LAS 检查。** 用获准 LAZ 读取器检查压缩点云，用专用 LAS 1.2 检查器核对未压缩子集，对照源元数据核验点数、范围与 CRS。
2. **DSM 生成。** 按米制投影坐标生成 DSM（如纽约示例 `EPSG:26918`，东 583,720–584,200、北 4,507,520–4,507,920，4 米格网、6 米搜索半径）并保留校验值。
3. **WebGL2 网格预览。** 登记 DSM 与高程参考后转换为 GLB，批准确切 GLB 摘要并对照查看器回执核对框架、原点与单位。[查看器配置](../../packages/gis/3d-web/README.zh.md)
4. **三维表面拾取。** 在 WebGL2 浏览器旋转缩放并点击表面读取米制局部 X/Y/Z，在倒计时结束前点击**添加选择到对话**。

> 检查已登记的 LAZ 和 LAS 子集，再按给定范围和格网设置从 LAZ 生成 DSM。请把地形网格做成浏览器预览。

**预期结果。** 产出两份检查报告、带校验值的 DSM 以及可返回局部表面坐标的交互式 WebGL2 预览。

![WebGL2 地形网格预览及局部坐标选点](../assets/manual/terrain-viewer.png)

<a id="aerial-imagery-reconstruction"></a>

## 航测影像检查与重建

1. **相机检查。** 在单次 16 MiB 限额内核对原始 JPEG 的相机元数据与 EXIF。
2. **重叠匹配。** 调用获准特征匹配器核验相邻航片同名点作为重叠证据。
3. **分阶段引擎检查与重建。** 按阶段确认宿主引擎就绪：COLMAP 用于匹配/稀疏重建，OpenDroneMap 获准配方用于稠密点云/正射图。
4. **成果核验。** 交付前检查输入清单、引擎回执与覆盖范围。

> 检查这些航片和相邻影像的重叠。列出这台主机能执行的重建阶段及各自所需的引擎。

**预期结果。** 产出相机元数据报告、可用匹配像对及明确的阶段引擎就绪清单。

<a id="control-network-and-gnss"></a>

## 控制网平差与 GNSS 定位

1. **一维水准平差。** 使用 GNU Gama 固定单个基准高程，核对权重与容差后保存待求高程、残差与全局检验报告。
2. **二维导线闭合。** 按项目容差（如平面 0.1 米、角度 60 角秒、高程 0 米）单独执行闭合检验。
3. **GNSS 观测质检。** 通过固定 GeoRinex 检查 RINEX 2.11 扫描历元数、覆盖范围与缺失字段。
4. **单点 GPS 解算。** 使用离线 RTKLIB 处理已登记 RINEX 2.10 观测与星历文件对，保存原始解与逐历元报告。

> 对已登记的水准网做平差，按给定容差检查闭合导线。保存两份报告并标出未通过的检查项。

> 检查约克站观测文件，用已登记的 GSI 观测与星历文件做单点定位。保存质检报告及已解算、未解算历元数。

**预期结果。** 分别生成水准平差、导线闭合、GNSS 质检与 RTKLIB 逐历元定位报告。

![导线闭合检查及离线 GPS 定位报告](../assets/manual/survey-positioning.png)

<a id="verify-deliverables-and-scientific-limits"></a>

## 成果核验

1. **地形成果。** 对照回执核对 DSM 校验值/CRS，以及网格三角面数、局部框架、原点与单位。
2. **测量报告。** 核对固定基准、待求点与观测数、权重、带符号残差及各项导线容差。
3. **GNSS 报告。** 核对测站标识、GPS 时间、解算/未解算历元比例与质检扫描范围。

| 指标 | 含义 | 判读要点 |
| --- | --- | --- |
| 带符号残差 / 最大绝对残差 | 平差高差减观测高差及最大绝对值。 | 结合符号、单位、权重与容差审查大残差。 |
| 95% 全局检验（χ²） | 加权残差与先验单位权方差及自由度的一致性。 | 未通过时须复核观测值与权重再验收。 |
| 平面 / 角度 / 高程闭合差 | 闭合导线各项偏移（米或角秒）。 | 将绝对值逐项对照各自容差。 |
| 扫描历元与缺失字段 | 已检历元及为空/为零的卫星观测码字段。 | 仅在已扫描范围内解读完整性。 |
| 已解算 / 未解算历元 | 有无匹配 RTKLIB 解的观测历元数。 | 对照总观测历元衡量定位可用率。 |

<a id="recover-from-common-errors"></a>

## 故障排查

| 现象 / 错误码 | 原因 | 处理方法 |
| --- | --- | --- |
| LAS 检查器拒绝压缩文件 | 专用 LAS 1.2 检查器仅接受未压缩数据。 | 改用获准 LAZ 读取器并先生成 DSM。 |
| 查看器无法打开或授权 | 浏览器不支持 WebGL2 或 GLB 摘要未获批。 | 换用 WebGL2 浏览器，对照回执核验 GLB 与查看器摘要。 |
| 地表选点已过期 | 发送前倒计时结束。 | 清除旧选点，重新拾取并在有效期内发送。 |
| 航测任务停在引擎检查 | 缺少所需 COLMAP / OpenDroneMap 引擎配置。 | 保留相机与匹配报告，配置获准引擎后重试。 |
| 相机检查拒收请求 | 单次 JPEG 总量超过 16 MiB。 | 分批提交并保留原始 EXIF。 |
| GNSS 工具无法启动 | 缺少固定 GeoRinex/RTKLIB 或 RINEX 文件对不匹配。 | 配置固定运行时并核对测站与 RINEX 版本/文件对。 |

<a id="honest-boundaries-and-advanced-tips"></a>

## 运行边界

- **三维拾取范围。** WebGL2 拾取返回格网三角网格交点（不支持 LAZ 原始回波）；无法核实的 CRS、高程单位或垂直基准须标为未知。
- **摄影测量范围。** 相机检查单次上限 16 MiB；稠密模型与正射图须配置兼容引擎（独立 DSM 网格不能作为航测重建证据）。[相机检查限制](../../packages/gis/photo-camera/README.zh.md)
- **测量与 GNSS 范围。** GNU Gama 仅做固定基准一维水准平差；RTKLIB 仅做无差分改正的独立 GPS 解算，外业精度与基准点稳定性须另行核验。[返回总览](../../README.zh.md)
