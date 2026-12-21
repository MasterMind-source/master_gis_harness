---
description: "分析多时相 Sentinel-2 影像，按空间分区训练 GeoAI 模型，并对冻结的留出数据执行离线评估。"
---

# 多源遥感与 GeoAI 建模评测

[English](geoai.md) | 中文

<a id="geoai-hardware-training-and-evaluation"></a>

<a id="geoai-硬件训练与评估"></a>

<a id="what-problems-it-solves"></a>

## 能解决什么问题

比较两个日期的 Sentinel-2 多光谱影像。用 `raster.spectral_index` 计算 NDVI 和 McFeeters NDWI，再用 `raster.change_detect` 生成带符号的 NDVI 差值图和按阈值划分的变化类别图。将影像与数字高程模型（DEM）或其他标签配对，即可开展监督学习。

按地理空间分块划分数据，避免相邻或重叠的像元在训练集、验证集和测试集之间造成数据泄漏。经过审查的 CUDA 驱动包括用于目标检测的 `yolo11`、用于语义分割的 `pytorch_segmentation`、用于双时相变化检测的 `pytorch_change_detection`，以及用于高程等连续像元目标的 `pytorch_pixel_regression`。空间表格分类或回归可用 `geoai.scaffold_tabular` 准备，在 CPU 上执行。

用离线 CPU 评估器在独立的地理留出集上评估选定模型。评估器使用冻结的模型和由摘要绑定的输入，全程无需加载 pickle。

**目录**

- [能解决什么问题](#what-problems-it-solves)
- [准备数据并启用能力](#prepare-data-and-activate-capabilities)
- [直接这样跟 AI 说](#ask-the-ai-directly)
- [使用工作台并确认运行](#use-the-workbench-and-confirm-the-run)
- [核验成果与科学边界](#verify-deliverables-and-scientific-limits)
- [常见报错与快速恢复](#recover-from-common-errors)

<a id="prepare-data-and-activate-capabilities"></a>

<a id="plan-for-available-hardware"></a>

<a id="按可用硬件规划"></a>

<a id="prepare-data-and-train"></a>

<a id="准备数据与训练"></a>

## 准备数据并启用能力

1. 将两期云优化 GeoTIFF（COG）影像、DEM 或其他标签及有效性掩膜放入 `assets/geoai/` 等可见的工作区目录。使用工作区相对路径，各级目录和文件名均避免以点开头。记录日期、波段标识、NoData、目标量的单位以及各输入的坐标参考系（CRS）和仿射变换。确认 DEM 和标签覆盖影像，并在同一个以米为单位的投影坐标系中与影像地理对齐。准备回归数据时保留各自的原始网格，使插值限定在各空间块内。
2. 桌面 Launcher 的**变化检测**预设会选中 `gis-pack-remote-sensing` 和 `gis-pack-terrain-hydro`。选包不授予资产使用权限。[packs.ts](../../packages/gis/launcher-core/src/packs.ts) 的编译环境不含 `GIS_PACK_CONFIG`，[supervisor.ts](../../packages/gis/launcher-core/src/supervisor.ts) 也不会转发 `GIS_RS_APPROVED_ASSETS` 等任意桌面环境变量。
3. 计算光谱指数前，运维人员必须在可信宿主环境中设置 `GIS_RS_APPROVED_ASSETS`，再用 `dsh --profile gis-remote-sensing` 启动。用 JSON 数组登记每份获批的 Float32 物理反射率栅格及其波段声明各自的路径和 SHA-256。该[配置](../../packages/gis/bundle-manifest/profiles.json)包含 `gis-rs-spectral`，不含 `gis-rs-change`。[光谱指数](../../packages/gis/rs-spectral/README.zh.md)
4. 检测变化前，在已构建的可信源码目录中，将 `GIS_PACK_CONFIG` 指向含 `gis-rs-change` 完整配置的私有 JSON 文件。设置 `workspaceRoot`，并在 `pairs` 中登记同一网格上的两期 NDVI 栅格、共用掩膜及注明日期的声明文件各自的路径和 SHA-256 摘要。将 `node packages/gis/bundle-manifest/compile.mjs --patch gis-pack-remote-sensing` 的输出保存为私有 Cordis 覆盖文件。保留光谱资产白名单设置，用 `dsh --profile gis-core --patch <file>` 启动。[宿主覆盖配置](../../packages/gis/bundle-manifest/README.zh.md#business-profile-compiler) · [变化检测](../../packages/gis/rs-change/README.zh.md)
5. 训练和评估使用暂存时指定 `--include-dev` 的独立可信开发发行版。同时需要开发和遥感能力时，选择 `gis-pack-geoai-dev` 和遥感包。开发包与旗舰全工作台包 `gis-pack-workbench-all` 分开。每个开发会话都需要明确授权。使用 Launcher 命令行时，验签和启动各传一次 `--authorize-geoai-dev`。桌面启动器会分别请求授权。[启动器配置](operations.zh.md#choose-and-verify-packs)
6. 离线工作前，请宿主操作人员准备固定版本的本地训练镜像 `gis-oci-gpu` 和 CPU 评估镜像 `gis-oci-eval`。调用 `geoai.plan_hardware` 并设置 `workload: reviewed-gpu`，检查沙箱能否运行 CUDA，再结合设备的实时状态核对建议的显存预算。[GeoAI Lab 参考](../../packages/gis/geoai-lab/README.zh.md)
7. 在配有 8 GB 显存的 RTX 级设备上，只运行一个训练进程，并将其他计算任务移出该 GPU。训练前在 GPU 宿主机执行以下命令，记录所选 GPU 空闲时的显存占用和计算进程列表。在获准的预算中，为 CUDA 上下文和内存分配留出余量。

```bash
nvidia-smi
```

<a id="ask-the-ai-directly"></a>

## 直接这样跟 AI 说

把提示词复制到对话中，替换示例路径和单位。需要宿主执行的步骤，由你审查方案后请实例操作人员执行。

### Sentinel-2 指数和变化检测

> 使用 `assets/geoai/` 中两期 Sentinel-2 数据。核对波段映射，将数据转换成物理反射率，并用掩膜剔除云与 NoData。请操作人员登记获准的输入及波段声明，再逐期调用 `raster.spectral_index` 计算 NDVI（B04 红光、B08 近红外）和 McFeeters NDWI（B03 绿光、B08 近红外，`NDWI_MCFEETERS` 搭配 `mcfeeters-1996-v1`）。把两期 NDVI 与比较掩膜对齐到同一网格，请操作人员登记影像配对。先给我看建议的带符号阈值，再用 `raster.change_detect` 输出后期减前期的 NDVI 差值和变化类别栅格。列出有效与排除的像元数及成果路径。

### 按空间隔离训练数据

像元回归准备脚本读取 `assets/vision.json` 中声明的数值 NPY 文件。为每个影像和标签数组提供各自北向朝上的仿射变换，并将二值有效性掩膜对齐到原始标签网格。

> 对 `assets/geoai/` 中的影像和 DEM 使用 `geoai.scaffold_vision`，设置 `task: continuous_regression` 和 `unit: m`。展示至少四个含有效像元的空间块，确保训练集、验证集和测试集互不重叠。冻结统一的投影网格、块大小、缓冲距离和随机种子。在原始网格上先分块划分，再重采样和切片。在各块内对连续波段和标签做双线性重采样，对有效性掩膜做最近邻重采样。使用 `geoai.run_python` 前，先展示确切的 CPU 准备脚本和输入摘要供我审批。训练清单排除测试文件。

### 在 8 GB RTX GPU 上训练连续像元回归

> 检查 `nvidia-smi` 基线，为 `pytorch_pixel_regression` 拟定通过审查的单进程 CUDA 方案。配置 `small_fcn_v1`、`tileSize: 256`、`batchSize: 1`、`gradAccumSteps: 4`、`amp: true`、`precision: fp16` 和 `loss: huber`。沿用准备数据时的目标单位，将 `vramBudgetMiB` 控制在当前可用余量内。展示 GPU UUID、预算、训练与验证文件及其记录的摘要，以及 `eval/vision-fit.json` 的 SHA-256，供我审批。请操作人员用 `approvedTrainer` 启动，训练时不挂载测试集，并导出一份自包含的 opset 17 ONNX 模型。

### 离线 CPU 留出评估

> 列出冻结的模型、训练清单、独立地理留出数据和各自的 SHA-256 摘要。核验留出划分与训练的 `splitSha256` 一致。经我审批后，请操作人员在离线 `gis-oci-eval` 镜像中用 `CPUExecutionProvider` 运行 `scoreHoldout`，全程零 pickle。报告 `uniqueValidPixels`、RMSE、带符号偏差、去偏 RMSE，以及 Pearson R 或其 `pearsonRStatus`。评估器返回 `SPLIT_MISMATCH` 时停止。

<a id="use-the-workbench-and-confirm-the-run"></a>

## 使用工作台并确认运行

Web 工作台截图的右侧是 NDVI 栅格预览，对话区显示连续像元回归训练和离线留出评估摘要。

![NDVI 预览旁的对话区显示像元回归训练和离线留出评估摘要](../assets/manual/manual-geoai-spectral-eval.png)

1. 在桌面启动器中选择 **GeoAI 开发 · 需授权**，阅读开发授权提示，分别确认验签和启动。每次确认仅对当次操作有效。
2. 在中文 Web 客户端查看 **GIS 能力引导**，确认可用工具及缺失能力，并在 **GeoAI 实验与评估** 卡片查看规划或 CPU 实验结果。需要核对具体字段时，展开 **原始参数与输出**，并检查其中列出的成果路径。
3. GPU 训练和 CPU 留出评估每次启动前都要明确审批。核对确切的输入、摘要和输出位置。训练还需核对驱动及显存预算，评估还需核对冻结的模型计算图和测试资产。审批后由宿主操作人员调用训练器或评估器。开发授权只用于启用开发包。
4. 在 Web GIS 预览区展开 **训练监控**（Training monitor）。浏览器支持目录访问时，使用 **打开实验目录**（Open experiment）实时刷新，也可以用 **选择文件**（Select files）打开 `metrics.jsonl` 快照。检测日志显示 `mAP`。连续像元回归日志可显示 `val_rmse`、`val_ubrmse` 和 `val_loss`，面板也能读取日志中已有的 `rmse`、`mae`、`l1`、`mse` 和 `huber`。在评估报告中查看独立留出得分。

<a id="verify-deliverables-and-scientific-limits"></a>

<a id="interpret-offline-evaluation"></a>

<a id="解读离线评估"></a>

## 核验成果与科学边界

在预览区打开指数、差值和变化类别 GeoTIFF。核对影像日期顺序、共用网格和比较掩膜。检查无效像元数，并对照两期影像检查按阈值划出的区域。云、阴影和季节变化也可能引起光谱差异。

- **检查划分隔离。** 保留至少四个含有效像元的空间块，在重采样和切片前冻结划分，并确认训练报告中的 `testVisible=false`。用开发数据选定模型。对空间表格建模，在同一训练集上做配对的随机和空间交叉验证（CV）。`spatialLeakageDelta` 为正表示随机交叉验证的结果更乐观，分类表现为更高的宏平均 F1，回归表现为更低的 RMSE。
- **冻结像元模型和留出集。** 留存一份自包含的 opset 17 `published/model.onnx`、对应的 `published/manifest.json` 以及训练回执中的清单摘要。保留数据准备记录 `eval/vision-holdout.json` 及其绑定的测试资产 `split.json`、`rasters.npy`、`labels.npy`、`mask.npy` 和 `windows.json`。静态检查用于核验成果结构。用带标签的留出集衡量预测表现。
- **核验离线评分。** 对像元回归、分割及变化掩膜，`scoreHoldout` 在 `gis-oci-eval` 中用 `CPUExecutionProvider` 运行 ONNX。评估器拒绝 pickle 和 NumPy 对象数组，并核对每个文件的摘要。确认 `evaluationMode: holdout_scored`，且 `splitSha256` 同时等于原始冻结划分文件的 SHA-256 和训练清单中的划分摘要。评分按 `(id, row, col)` 对有效原始像元去重，跳过填充区与无效标签，并按场景、窗口行、窗口列和清单顺序保留首个有效预测。有效标签冲突时停止评分。仅提供权重会返回 `VISION_GRAPH_REQUIRED`。
- **结合任务解释指标。** 像元回归报告的 RMSE、带符号偏差（预测值减标签值）和去偏 RMSE 均与目标量的单位一致。Pearson R 无量纲。多个样本的目标值恒定时，`pearsonRStatus` 为 `zero_variance_target`，结果省略相关系数数值。地理目标检测需使用带标签的测试场景，对回投后的预测评分。分割和变化掩膜使用平均交并比与 F1。
- **检查 GPU 资源释放。** 工作进程退出后，确认 NVIDIA 管理库（NVML）在同一 GPU UUID 上报告 `computePids=[]`，且显存占用回落到实测基线上方 16 MiB 以内。检查失败或无法检查时，GPU 将被隔离，直到重新核对通过。[运行时资源配置](../../packages/gis/sandbox-runner/README.zh.md)

<a id="recover-from-common-errors"></a>

## 常见报错与快速恢复

根据报告的情况，检查需要更正的输入或重新取得的授权。

| 现象 | 恢复方法 |
| --- | --- |
| 开发能力缺失或被拒绝 | 使用暂存时指定 `--include-dev` 的可信开发发行版。将 `gis-pack-geoai-dev` 与旗舰包分开选择，命令行每次验签和启动都传入 `--authorize-geoai-dev`，或在桌面启动器中逐次确认。 |
| 更改划分参数或网格后出现 `SPLIT_MISMATCH` | 恢复与本次训练绑定的原始划分及配套资产。若要更改块大小、缓冲距离、随机种子或参考网格，先重新划分并训练，再评分。 |
| `VISION_GRAPH_REQUIRED` | 使用已发布的 ONNX 计算图及其由回执绑定的清单。手头只有权重时，请从经过审查的训练运行获取 ONNX 导出文件。 |
| `GPU_BUSY` 或 CUDA 显存不足 | 等待占用进程退出并核对空闲显存基线。任务结算后，在 8 GB GPU 上以单进程、256 × 256 切片、批大小 1、梯度累积 4 和 FP16 AMP 重试。若仍超出可用显存，审查更小的切片尺寸并重新准备训练数据。 |
| 离线 OCI 镜像缺失 | 用 [`gis-doctor`](../../scripts/gis-doctor/README.zh.md) 检查宿主机的 OCI 运行时。请操作人员从可信离线介质核验并导入固定的 `gis-oci-gpu` 或 `gis-oci-eval` 镜像。 |
| 随机交叉验证远好于空间交叉验证 | 将差距视为数据泄漏警报。检查样本是否过近、覆盖范围是否重叠，以及分块或缓冲区是否过小。修正划分后在开发数据上重做配对比较。测试分区留到最后评分。 |
