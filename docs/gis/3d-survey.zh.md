---
description: "检查本地 LiDAR 点云、生成 DSM 并在离线三维查看器中拾取坐标，以及核验 GNU Gama 一维水准网平差结果。"
---

# 三维点云与大地测量

[English](3d-survey.md) | 中文

<a id="what-problems-it-solves"></a>

## 能解决什么问题

检查本地 LAS 或 LAZ 格式的 LiDAR 点云。在米制格网上生成数字表面模型（DSM），再在隔离的离线 WebGL2 查看器中打开地形网格。在网格上拾取一点，将其坐标附加到下一条提问。

使用 GNU Gama 对具有一个固定水准基点高程的一维水准网进行平差。使用成果前，检查平差高程、残差和总体统计检验结果。

**目录**

- [能解决什么问题](#what-problems-it-solves)
- [准备数据并启用能力](#prepare-data-and-activate-capabilities)
- [直接向 AI 提问](#ask-the-ai-directly)
- [在工作台确认选点](#use-the-workbench-and-confirm-the-selection)
- [核验成果与科学适用范围](#verify-deliverables-and-scientific-limits)
- [常见错误与快速恢复](#recover-from-common-errors)

<a id="prepare-data-and-activate-capabilities"></a>

## 准备数据并启用能力

将输入文件复制到已授权工作区内的可见目录。使用相对于工作区的路径，避开符号链接和名称以点开头的文件夹。创建可写的 `runs/` 目录，并为输出选择尚未使用的名称。

| 输入 | 准备事项 |
| --- | --- |
| LiDAR 点云 | 将本地 `.las` 或 `.laz` 文件放入 `assets/`。保留水平坐标参考系统（CRS）、高程单位和垂直基准的来源记录。请宿主（Host）运维人员在 GIS 运行环境中配置支持 LAS/LAZ 的兼容 PDAL 版本。 |
| DSM 格网 | 使用以米为单位的投影水平 CRS，在该 CRS 下指定范围、像元大小和搜索半径。范围应覆盖整数个像元。生成三维网格前，核实输入高程的单位。 |
| 一维水准网 | 将已获授权的 UTF-8 GNU Gama XML 文件放入工作区，例如 `assets/leveling.gkf`。使用一个固定水准基点高程（`fix="z"`）、待定高程（`adj="z"`）和以米为单位的独立高差观测（`dh`）。声明观测权、垂直基准和高程类型，并在 XML 中填入来源规定的绝对容差 `tol-abs`，单位为毫米。宿主运维人员负责审批文件并配置受支持的 `gama-local` 后端。[水准网输入与权重](../../packages/gis/survey-adjustment/README.zh.md#deploy-and-invoke) |

在桌面 Launcher 中，**测量建模**会选中**三维与点云**（`gis-pack-3d-pointcloud`，含 `3d-web`）和**大地测量**（`gis-pack-geodesy-survey`）。选包后核验实例。针对这些任务，源码配置 `gis-3d-survey` 仅列出需资产授权的 `three_d.convert`、`three_d.convert_surface` 和 `three_d.web.prepare_viewer`，不含点云处理和水准平差工具。[选择并核验业务包](operations.zh.md#activate-domain-tools)

**可信宿主配置。** 使用 `3d-pointcloud` 时，为 `gis-pointcloud-io`（`pointcloud.io`）和 `gis-pointcloud-surface`（`pointcloud.surface`）配置工作区、Python、PDAL 和资源限额。使用 `geodesy-survey` 时，为 `gis-survey-adjustment`（`survey.adjust_network`）配置工作区、`backendPath`、`backendSha256` 和获批的 `inputs`。

在已构建的可信源码目录中，将 `GIS_PACK_CONFIG` 指向一份私有 JSON 文件，按上述插件 ID 填写完整配置。将 `node packages/gis/bundle-manifest/compile.mjs --patch gis-pack-3d-pointcloud gis-pack-geodesy-survey` 的输出保存为私有 Cordis 覆盖文件，用 `dsh --profile gis-core --patch <file>` 启动。仅在桌面选包无法提供这些配置。[宿主覆盖配置](../../packages/gis/bundle-manifest/README.zh.md#business-profile-compiler)

**网格拾取的必要条件。** [默认配置](../../packages/gis/bundle-manifest/profiles.json)从宿主环境读取 JSON 数组。桌面的 [supervisor.ts](../../packages/gis/launcher-core/src/supervisor.ts) 不转发 `GIS_3D_*`。每个阶段更新环境后，都要重新启动可信宿主。

1. 转换前设置 `GIS_3D_DATASETS` 和 `GIS_3D_FRAMES`（仅处理 DSM 时两者均可设为 `[]`）。在 `GIS_3D_SURFACES` 中登记 `runs/dsm.tif`，填写 `id`、`path`、作为 `revision` 的 SHA-256 和已核实的 `heightReference`。[表面转换](../../packages/gis/3d-conversion/README.zh.md)
2. 生成查看器前，在 `GIS_3D_WEB_INPUTS` 中授权生成的 `assets/<output_dir>/surface.glb`。填写准确的 `path`、小写 `sha256`、`objectId`、局部坐标系 `frameId`、`originM`、`source`、`sourceVersion`、`terms` 和 `attribution`。根据收据核对朝上的坐标轴，并设置 `allowPreviewCopy: true` 以允许嵌入。稍后打开查看器时使用查看器自身的 SHA-256。[查看器配置](../../packages/gis/3d-web/README.zh.md#deploy-and-invoke)

<a id="ask-the-ai-directly"></a>

## 直接向 AI 提问

将需要的提示词复制到对话框。根据测区实际情况替换示例路径和 10 米像元大小。

### 检查点云

> 离线检查 `assets/points.laz`，报告点数、范围和内嵌 CRS。如有 PDAL 的有界分类读回结果，请列出类别代码、计数和样本量。说明哪些统计覆盖整个文件，哪些来自样本。标明无法读取的字段、未知的高程单位和垂直基准。

### 生成米制 DSM

> 从 `assets/points.laz` 生成 10 米分辨率的最大高程 DSM。先向我展示已核实的米制投影 CRS、按像元对齐的格网范围和搜索半径。CRS 或单位未知或不一致时，先暂停并向我确认。将 GeoTIFF 保存为 `runs/dsm.tif`，并报告读回核验的格网行列数、有效像元数、NoData 像元数和高程范围。

### 打开三维查看器并询问所选点

> 将已登记的 `runs/dsm.tif` 转成地形 GLB。给我 GLB 路径、SHA-256 和坐标系收据，然后暂停等待宿主审批。运维人员授权 GLB 和预览复制后，再生成离线 WebGL2 查看器。给我 `viewer.html` 的路径和收据中的查看器授权 SHA-256。请我拾取一点并将其附加到下一条消息。

> 使用这条消息附带的点，给出它在查看器局部米制坐标系中的 X、Y、Z。解释网格高程的含义，报告来源记录中的高程参考，缺少记录时请标明未知。

### 对一维水准网做平差

> 使用 GNU Gama 对已获授权的 `assets/leveling.gkf` 执行固定基准的一维水准网平差，输出到 `runs/leveling`。检查高差方向、权重和声明的 `tol-abs`。读回 `adjustment.json` 和 `gama.xml`，报告固定水准基点、平差高程、以毫米为单位的带符号残差、自由度、卡方统计量和 95% 总体检验结论。如果发布失败，请给出错误，并在输出包含详情时指出失败的检查项。

<a id="use-the-workbench-and-confirm-the-selection"></a>

## 在工作台确认选点

1. 在工作台文件面板中打开生成的 `viewer.html`。如果**3D 沙箱预览**要求授权，输入查看器产物收据中的 SHA-256，再点击**加载授权 3D 视图**。
2. 拖动旋转、滚动缩放，然后在画布中点击地表。在选区摘要中核对对象、以米为单位的局部 X、Y、Z 和坐标系。
3. 点击**添加选择到对话**。宿主签发一次性选区凭证（nonce），工作台将附件加入对话输入框。倒计时显示距离 `expiresAt` 的剩余时间，归零前发送追问。
4. 如果选区过期，先从输入框移除旧附件。点击**清除并重选**，回到画布重新拾取，再确认新的选区。

在中文对话中，可请 AI 用中文整理两张 GIS 摘要卡。点云卡列出点数、范围、CRS，并在有界分类读回可用时列出分类计数和样本量。水准卡列出平差高程、带符号残差、自由度、卡方统计量和总体检验结果。根据对话摘要找到对应的工具输出或文件，并在其中确认结果状态。

![隔离的 WebGL2 地形网格，拾取坐标已附加到对话输入框](../assets/manual/manual-3d-pointcloud-picking.png)

右栏展示已附加的地形选点和倒计时。左栏的水准平差摘要同时展示独立求解结果和发布校验失败提示。

<a id="verify-deliverables-and-scientific-limits"></a>

## 核验成果与科学适用范围

| 成果 | 核验内容 |
| --- | --- |
| LAS/LAZ 读回结果 | 将文件标识、点数、范围和内嵌 CRS 与来源记录对照。对 LAZ 执行有界读回。样本只反映抽取记录中出现的类别，无法据此确定全文件分类总数或分类准确率。 |
| DSM GeoTIFF | 检查范围、分辨率、有效像元数、NoData 像元数和高程范围。DSM 取搜索半径内输入点的最高 Z 值，并保留来源的高程参考。建筑、植被和异常点均可能产生高值。 |
| 地形 GLB 与查看器 | 检查 GLB 的来源收据、坐标系和原点。WebGL2 查看器拾取的是由 LAZ 派生的 DSM 三角网表面上的交点。查看器的适用范围仅限网格表面，无法直接拾取未格网化的原始 LAZ 点记录。 |
| GNU Gama 输出 | 在 `adjustment.json` 中核对固定水准基点、高程、残差（平差值减观测值）、权重和自由度。将各观测的残差平方除以对应的观测方差，再求和复算卡方统计量。GNU Gama 在 `gama.xml` 中以三位小数输出 `sigmaRatio` 和总体检验界限。读回按这一精度核对标准差比值，并拒绝相互矛盾的残差或检验结论。这里的 GNU Gama 平差仅支持固定基准的一维水准网。通过 95% 总体检验无法证明外业精度或基点稳定性。 |

分别核实水平 CRS、高程单位和垂直基准。DSM 工具会核对内嵌 CRS 与指定的投影 CRS 是否一致。如果文件没有内嵌 CRS，使用有来源记录支持的声明，并核实读回将它标记为 `CALLER_DECLARED`。任何参考信息仍未知时，保留未知状态，并暂停重投影、叠加或高程比较。查看器按声明的局部坐标系报告坐标。

<a id="recover-from-common-errors"></a>

## 常见错误与快速恢复

| 现象 | 恢复操作 |
| --- | --- |
| `3d-pointcloud`、`3d-web` 或 `geodesy-survey` 工具不可用 | 请运维人员核对当前宿主的[插件配置和资产授权](#prepare-data-and-activate-capabilities)，包括 PDAL 和水准平差后端。遇到 `COPY_NOT_APPROVED` 时，先确认已获准嵌入该 GLB 文件再重试。 |
| `.gkf` 无效或缺少 `tol-abs` | 核对 GNU Gama XML 的命名空间、水准基点、点号、高差和权重。将来源规定的、以毫米为单位的绝对容差填回 `tol-abs`。重新申请批准修正后的输入。 |
| 水准观测或读回结果出现矛盾，触发 `OUTPUT_QC_FAILED` | 将成果视为未发布。对照外业记录检查观测方向、单位、权重和固定高程。检查 GNU Gama 是否依据 `tol-abs` 拒绝了观测，以及摘要与残差是否一致。修正已证实的数据错误后重试。 |
| 无头或无 GPU 的浏览器无法使用 WebGL2 | 换用能创建硬件或软件 WebGL2 上下文的浏览器，重新打开已获授权的查看器。降级视图会显示产物信息，此时无法在三维画布上拾取。 |
| 选区过期 | 移除旧附件，点击**清除并重选**，回到三维画布重新拾取，发送前附加新的选区。 |
