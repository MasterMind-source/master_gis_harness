---
description: "按硬件预算规划川西遥感实验、防止空间泄漏、监控租约 GPU 训练，并在离线 CPU 上完成零 pickle 留出评测。"
---

# 多源遥感与 GeoAI 建模评测

[English](geoai.md) | 中文

<a id="geoai-hardware-training-and-evaluation"></a>

<a id="geoai-硬件训练与评估"></a>

<a id="what-problems-it-solves"></a>

本手册对应**能力体系 4（辅助空间模型训练与推理 GeoAI）**：覆盖硬件与显存盘点、空间防泄漏划分、表格空间建模、租约 GPU 视觉训练（检测、变化检测、分割、像元回归）及零 pickle 离线 CPU 评测。

**目录**

- [前提与整合包](#prepare-data-and-activate-capabilities)
- [硬件盘点与空间划分](#plan-for-available-hardware)
- [空间表格建模](#spatial-tabular-modeling)
- [视觉训练与监控](#prepare-data-and-train)
- [离线零 pickle CPU 评测](#verify-deliverables-and-scientific-limits)
- [故障排查](#recover-from-common-errors)
- [运行边界](#honest-boundaries-and-advanced-tips)

<a id="prepare-data-and-activate-capabilities"></a>

## 前提与整合包

| 任务 | 签名整合包与输入 |
| --- | --- |
| 影像与标签准备 | `gis-pack-remote-sensing.dspack`（变化检测场景 `gis-pack-scenario-change-detection.dspack` 会同时选入地形整合包）。以岷江走廊为例，登记两期对齐的 Sentinel-2 L2A 影像及共同有效像元掩膜，记录采集日期与标签来源。 |
| 模型训练与评分 | 使用 `--include-dev` 准备受信任开发发行版，在独立实例选用 `gis-pack-geoai-dev.dspack`，并在验签和启动两步分别传入 `--authorize-geoai-dev`（或在启动器分别确认）。 |
| 计算运行时 | 视觉训练需兼容 CUDA 的 NVIDIA GPU 与获准本地 GPU 运行时；表格拟合与独立评分使用获准离线 CPU 运行时。[运行时要求](../../packages/gis/sandbox-runner/README.zh.md) |

<a id="plan-for-available-hardware"></a>

<a id="按可用硬件规划"></a>

<a id="ask-the-ai-directly"></a>

## 硬件盘点与空间划分

1. **硬件盘点。** 记录 GPU 型号、设备 UUID、实时空闲显存与可用系统内存。规划输出分别报告通用 OCI GPU 探测状态与获准的直接 UUID 训练器状态（在操作员按 `superviseGpu` 批准启动前保持 `executionAuthorized: false`），按两项预算设定切片与批大小。
2. **空间分组。** 采用米制投影坐标划定互不重叠的训练、验证与盲测区并设隔离带（如岷江走廊西/中/东分区，或 10 米桥梁影像 800 米隔离带）。
3. **冻结划分。** 在重采样或切片前锁定分块尺寸、隔离带、随机种子、参考格网与输入摘要；留出数据不参与拟合选型，空间分组 ID 不进入特征。

> 检查 GPU 和可用内存，为这份数据建议切片尺寸、批大小和空间留出划分。

**预期结果。** 方案明确设备与内存预算，并产出绑定输入摘要的冻结空间划分。

<a id="spatial-tabular-modeling"></a>

## 空间表格建模

1. **样点表准备。** 以高程、距水系距离与两期植被指数作数值特征，以 ESA WorldCover 水体标签作分类目标、DEM 坡度（度）作回归代理，起步采用 2 千米分块与 100 米隔离带。
2. **审批 CPU 拟合。** 核对准备/拟合脚本、特征与目标字段、划分、输入及输出路径，启动获批拟合保存 JSON 模型与开发指标。
3. **验证核对。** 检查各分区样本数、混淆矩阵与度单位误差，再将冻结测试集送入独立 CPU 评分。

> 用这张样点表训练水体分类和坡度回归模型。按空间分块划分数据，报告各分区样本数和验证指标。

**预期结果。** 产出冻结划分、可读 JSON 模型（线性模型含系数）及分分区验证指标。

![包含分类与回归结果的表格空间留出报告](../assets/manual/spatial-holdout-results.png)

<a id="prepare-data-and-train"></a>

<a id="准备数据与训练"></a>

<a id="use-the-workbench-and-confirm-the-run"></a>

## 视觉训练与监控

1. **按需规划。** 启用视觉规划生成实验配置与 CPU 数据准备脚本，核对影像与标签对齐、有效掩膜、空间划分与固定训练驱动。
2. **单进程 GPU 审批。** 核对确切输入摘要、GPU UUID、驱动、显存预算、切片/批大小与挂载目录（仅限训练与验证数据），在宿主 GPU 租约下启动。
3. **实时监控。** 在 Web GIS 预览打开**训练监控**，通过**打开实验目录**实时刷新或**选择文件**加载 `metrics.jsonl` 快照，基于验证集选定权重与阈值。

| 任务 | 配置 | 监控指标 |
| --- | --- | --- |
| YOLO11 桥梁检测 | OSM 桥梁框单类检测，切片保留空间隔离带。 | 损失、mAP@0.50、mAP@0.50–0.95、召回率。 |
| 双时相水面变化检测 | 两期对齐影像 + 共同掩膜 + Landsat 参考，256 × 256 切片。 | 损失、变化类 F1、IoU、召回率、误报率。 |
| 地表覆盖分割 | 对齐 ESA WorldCover 林地与永久水体标签，掩蔽其他与无效像元。 | 损失、mIoU、Dice、前景占比。 |
| 连续像元回归 | 对齐哥白尼 DEM 目标（米），显存受限时先用 256 × 256、批大小 1。 | 损失、验证 RMSE、无偏 RMSE。 |

> 为已登记的桥梁框拟定单类 YOLO11 实验，给出空间划分和数据准备脚本。

![训练监控中的 YOLO11 训练与验证指标](../assets/manual/object-detection-training.png)

> 用已登记的影像和参考掩膜规划双时相水面变化检测，给出对齐、切片和稀少变化的评估指标。

![双时相变化检测方案与训练监控](../assets/showcase/change-detection-training.webp)

> 使用已登记的地类标签，为林地和永久水体拟定分割实验。

> 用已登记的影像和 DEM 拟定像元回归实验，估算以米为单位的高程。

**预期结果。** 获批训练程序记录训练与验证曲线并发布带回执的模型；泛化能力以独立留出报告为准。

<a id="verify-deliverables-and-scientific-limits"></a>

<a id="interpret-offline-evaluation"></a>

<a id="解读离线评估"></a>

## 离线零 pickle CPU 评测

1. **选定发布模型。** 按训练回执核对 ONNX 计算图与清单摘要（视觉）或 JSON 特征顺序（表格）。
2. **独立 CPU 评分。** 核对原始划分与测试文件摘要，启动单独获批的离线 CPU 评估器。
3. **留出解读。** 将分数与有效样本/像元/目标数、混淆计数及正类召回率一并判读（水体或变化类稀少时尤为关键）。

> 对已发布的模型执行冻结留出集评测，报告样本数、任务指标及主要误差来源。

**预期结果。** 分数绑定模型与测试文件摘要，重叠切片区域对每个有效源像元仅计一次。

| 指标 | 含义 | 判读要点 |
| --- | --- | --- |
| 宏平均 F1（Macro F1） | 各类 F1 等权均值。 | 稀少类别务必结合各类单分与样本数判读。 |
| IoU / mIoU / Dice | 重叠比（交并比与 `2×交集/(预测+参考)`）。 | 将水体/变化类与背景多数类分开查看。 |
| 召回率 / 误报率 / 前景占比 | 正类检出比、负类误报比、预测前景比。 | 对比预测与参考前景占比，识别退化为全判多数类。 |
| mAP@0.50 / mAP@0.50–0.95 | 检测框 IoU 0.50 及 0.50–0.95 多阈值平均精确率。 | 在验证集选定置信度下同步核对误检与漏检。 |
| MAE / RMSE / 无偏 RMSE / 平均偏差 | 目标单位（米或度）下的绝对、均方、去偏与带符号误差。 | 对比 RMSE 与无偏 RMSE 判断系统偏差。 |
| 决定系数（R²） | 相对留出均值基线的解释度。 | 负值劣于均值基线；常值目标或单有效像元无定义。 |

<a id="recover-from-common-errors"></a>

## 故障排查

| 现象 / 错误码 | 原因 | 处理方法 |
| --- | --- | --- |
| `DEVELOPER_GRANT_REQUIRED` | 验签或启动缺少显式开发授权。 | 使用 `--include-dev` 准备发行版，并在验签和启动两步均传入 `--authorize-geoai-dev`（或在启动器分别确认）。 |
| `SPLIT_MISMATCH` | 划分摘要缺失或变更，评估器拒绝出分。 | 恢复原始划分与测试文件，或冻结新划分重新训练后再评。 |
| GPU 训练超出预算被拒 | 空闲显存/内存不足或存在租约冲突。 | 刷新硬件盘点、缩小切片/批大小或等待租约释放。 |
| 训练退出后 GPU 被隔离 | 退出遥测检查失败或不可用。 | 由操作员检查同卡并重新通过遥测核对解除租约。 |
| 训练监控无法打开目录 | 浏览器不支持目录访问接口。 | 使用**选择文件**载入 `metrics.jsonl`。 |
| `VISION_GRAPH_REQUIRED` | 评估请求仅有权重，缺少已核验 ONNX 图。 | 指定训练回执绑定的已发布 ONNX 计算图与清单。 |

<a id="honest-boundaries-and-advanced-tips"></a>

## 运行边界

- **整合包互斥与审批。** 即使有开发授权，`gis-pack-workbench-all.dspack` 仍拒绝与 `gis-pack-geoai-dev.dspack` 同开；整合包授权仅开放工具，拟合、训练与评测均须分别审批。
- **固定训练器与显存清理。** 视觉训练限定四种固定训练器，单进程独占一块租约 GPU，禁止任意 GPU 脚本；退出后确认计算进程数为 0 且显存高于基线不超过 16 MiB。
- **零 pickle 评分。** 离线 CPU 视觉评分使用 ONNX Runtime，禁止 pickle 与 NumPy 对象数组。
- **科学边界。** 运行完成仅确认可执行性，实际应用须依据独立留出误差、漏检与样本量判断。[返回总览](../../README.zh.md)
