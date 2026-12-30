---
description: "在 CPU 上拟合空间表格模型，在独占 GPU 租约下训练视觉模型，并对冻结留出集进行离线评测。"
---

# GeoAI 空间建模与离线评测

[English](geoai.md) | 中文

<a id="what-problems-it-solves"></a>

依据实时硬件预算规划空间实验。在数据准备阶段，先冻结地理划分，再重采样或切片。可在 CPU 上拟合表格模型，也可由宿主在租约 GPU 上训练视觉模型。用零 pickle 离线 CPU 评估器对发布模型进行独立留出评分。

**手册导读**

- [操作入门](operations.zh.md#set-up-the-workbench)
- [可视化工作室](visualization-studio.zh.md#map-selection-and-visual-review)
- [创造模式](creation-mode.zh.md#author-and-trial-extensions)
- [计算流程](workflows.zh.md#use-the-workbench-and-confirm-the-run)
- **GeoAI** (本页)
- [领域计算速查](domain-recipes.zh.md#vector-and-spatial-sql)

**目录**

- [前提与整合包](#prerequisites-and-packs)
- [硬件盘点与防泄漏空间划分](#plan-for-available-hardware)
- [空间表格建模](#tabular-modeling)
- [单 GPU 租约视觉训练与监控](#prepare-data-and-train)
- [离线零 pickle 评测](#interpret-offline-evaluation)
- [故障排查](#recover-from-common-errors)
- [运行边界与进阶导读](#honest-boundaries-and-advanced-tips)

<a id="prerequisites-and-packs"></a>

## 前提与整合包

准备输入前，先核验签名整合包和运行时。[整合包选择与核验](operations.zh.md#choose-and-verify-packs)

| 任务 | 签名整合包与输入 |
| --- | --- |
| 影像与标签准备 | `gis-pack-remote-sensing.dspack`（变化检测场景 `gis-pack-scenario-change-detection.dspack` 会同时选入地形整合包）。以岷江走廊为例，登记两期对齐的 Sentinel-2 L2A 影像及共同有效像元掩膜，记录采集日期与标签来源。 |
| 模型训练与评分 | 在能验证 POSIX 私钥属主和权限的宿主上另建实例，选用 `gis-pack-geoai-dev.dspack`。原生 Windows 无法通过此检查。`gis-pack-geoai-dev` 与 `gis-pack-workbench-all` 互斥。 |
| 计算运行时 | 视觉训练需兼容 CUDA 的 NVIDIA GPU 与获准本地 GPU 运行时。表格拟合与独立评分使用获准离线 CPU 运行时。[运行时要求](../../packages/gis/sandbox-runner/README.zh.md) |

构建可信开发发行版时，在签名前的两个实体化暂存命令中均传入 `--include-dev`，以纳入开发整合包及其预构建的离线试跑程序。[发布者签名](operations.zh.md#sign-a-release)

对开发实例运行启动器的 `verify` 与 `start` 时，分别传入 `--authorize-geoai-dev`，也可在 master_gis 提示授权时确认本次启动。缺少授权或所选整合包冲突时返回 `DEVELOPER_GRANT_REQUIRED`。

内容中心的**会话授权**通过 `grantStatus(session)` 只读查看待使用的 GeoAI CPU 授权，查看不会消耗授权。即使 GeoAI Lab 未挂载，此处也会显示有效的开发创作授权。

暂存 GPU 容器时，将 `GIS_GPU_PYTHON_ROOT` 设为独立 CPython 3.12 安装的规范绝对根目录。暂存过程检查 `bin/python3.12`、`lib/python3.12` 和解释器的目标机器类型、安装前缀、SOABI 与扩展后缀，同时检查轮子与 `cp312` 的兼容性、64 位小端 ELF 二进制的架构及其声明依赖与 Python ABI 的兼容性。运行时或轮子不兼容时，构建在暂存阶段停止。

<a id="plan-for-available-hardware"></a>

## 硬件盘点与防泄漏空间划分

Doctor v2 分别报告 `geoai_cpu` 和 `geoai_gpu` 两项能力。满足核心要求时，即使缺少 GPU，也可仅启动核心功能。已挂载的 GeoAI Lab 条目会在内容中心显示报告中的 CPU 状态 `blocked` 或 `degraded` 及其原因。规划 GPU 训练前，单独检查 `geoai_gpu` 能力。

Linux Docker 的标准 CUDA 探测失败时，Doctor 可在无需 CDI 的情况下重试，使用与 `approvedTrainer` 相同的 NVML 验证设备映射和只读驱动库挂载。探测通过表示运行环境已就绪。训练仍需单独获批并取得独占租约。[环境检查](operations.zh.md#choose-and-verify-packs)

1. **硬件盘点。** 记录 GPU 型号、设备 UUID、实时空闲显存与可用系统内存。规划分别报告通用 OCI GPU 探测状态与获准的直接 UUID 训练器状态。这些结果仅供参考，并报告 `executionAuthorized: false`。按两项内存预算设定切片与批大小。
2. **空间分组。** 采用米制投影坐标划定互不重叠的训练、验证与盲测区并设隔离带（如岷江走廊西/中/东分区，或 10 米桥梁影像 800 米隔离带）。
3. **冻结划分。** 在数据准备阶段先锁定分块尺寸、隔离带、随机种子、参考格网与输入摘要，再重采样或切片。留出数据不参与训练或模型选型，空间分组 ID 不进入特征。

> 检查 GPU 和可用内存，为这份数据建议切片尺寸、批大小和空间留出划分。

**预期结果。** 硬件规划推荐设备、切片与批大小配置以及内存预算。地理划分先作为建议，在数据准备阶段与输入摘要一起冻结。

<a id="tabular-modeling"></a>

## 空间表格建模

1. **样点表准备。** 以高程、距水系距离与两期植被指数作数值特征，以 ESA WorldCover 水体标签作分类目标、DEM 坡度（度）作回归代理，起步采用 2 千米分块与 100 米隔离带。
2. **审批 CPU 拟合。** 核对准备/拟合脚本、特征与目标字段、划分、输入及输出路径，启动获批拟合保存 JSON 模型与开发指标。
3. **验证核对。** 检查各分区样本数、混淆矩阵与度单位误差，再将冻结测试集送入独立 CPU 评分。

> 用这张样点表训练水体分类和坡度回归模型。按空间分块划分数据，报告各分区样本数和验证指标。

**预期结果。** CPU 拟合保存冻结划分和可读 JSON 模型，报告各分区样本数，并生成验证指标和启用时的交叉验证指标。默认估计器是常量基线。仅线性估计器产出系数。模型选型期间保持测试集隔离，再单独运行 CPU 任务进行独立评分。

![包含分类与回归结果的表格空间留出报告](../assets/manual/spatial-holdout-results.png)

<a id="prepare-data-and-train"></a>

## 单 GPU 租约视觉训练与监控

GPU 训练由可信宿主的固定训练器 `approvedTrainer` 启动。发行版须经 `--include-dev` 打包，验证和启动须分别提供 `--authorize-geoai-dev` 或相应桌面确认。每次训练仍须审阅固定驱动、输入和显存预算并单独审批。任意 GPU 脚本会返回 `BLOCKED_NO_HW_VRAM_ISOLATION`。需要自定义数据准备时，走逐次审批的 CPU 路径。

1. **按需规划。** 在 Web 对话中请求视觉实验方案与 CPU 数据准备脚本。申请训练审批前，核对影像与标签对齐、有效掩膜、已冻结的地理划分和所选固定训练驱动。
2. **独占 GPU 审批。** 核对确切输入摘要、GPU UUID、获准的固定驱动、显存预算以及切片与批大小。挂载仅限训练与验证数据。训练须在获批后由宿主调用 `approvedTrainer`，在独占租约下用一块 GPU 启动单个进程。
3. **实时监控。** 在 Web GIS 预览打开**训练监控 → 会话训练任务**，跟踪当前会话已授权的 CPU 或 GPU 训练。自动选择优先使用最新的运行中任务，没有运行中任务时选最近完成的任务。基于验证集选定检查点与阈值。

检查本地文件时，可用**打开实验目录**从目录刷新指标，或用**选择文件**加载 `metrics.jsonl` 快照。统一的 `metricsMiB` 将 `metrics.jsonl` 容量限制为 1–64 MiB，默认 4。由宿主提供该值时，面板锁定此设置。`pointLimit` 将图表点数限制为 100–2,000（默认 500），`pollSeconds` 将刷新间隔限制为 1–30 秒（默认 2 秒）。

宿主通过 `gisTrainingMonitor.registerTraining` 将训练登记到实时会话。`session/listTrainingRuns(sessionId)` 返回 `metricsMiB` 和 `runs`。每项任务包含 `runId`、`kind`（`cpu` 或 `gpu`）、`model`、`status`（`active` 或 `completed`）、`startedAt` 及可选的 `finishedAt`。

`session/readTrainingMetrics(sessionId, runId, cursor?)` 返回 `rows`、`cursor`、`reset` 和 `more`，单次最多读取 128 KiB。两项 RPC 在 LiveShare 中均为 `owner-only`，仅会话所有者可调用。列表只包含当前会话的任务，跨会话查询或无效任务查询返回 `null`，且不附带详情。RPC 响应不含宿主目录路径。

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

**预期结果。** 获批训练程序记录训练与验证曲线并发布带回执的模型。泛化能力以独立留出报告为准。

<a id="interpret-offline-evaluation"></a>

## 离线零 pickle 评测

1. **选定发布模型。** 对照训练回执核对视觉模型发布的 ONNX 计算图与清单摘要，或核对表格模型的 JSON 文件及特征顺序。
2. **独立 CPU 评分。** 核对原始划分及测试文件摘要。单独获批后，宿主调用 `scoreHoldout` 启动离线 CPU 评估器。视觉模型使用 ONNX Runtime，表格模型使用 JSON。评估器拒绝 pickle 与 NumPy 对象数组。
3. **留出解读。** 将测试摘要与有效样本数、像元数或目标数、混淆计数及正类召回率一并判读。单独检查稀少的水体或变化类别。

宿主完成评分后，报告样本数、任务指标与主要误差来源。

**预期结果。** 分数绑定模型与测试文件摘要，重叠切片区域对每个有效源像元仅计一次。

| 指标 | 含义 | 判读要点 |
| --- | --- | --- |
| 宏平均 F1（Macro F1） | 各类 F1 等权均值。 | 稀少类别务必结合各类单分与样本数判读。 |
| IoU / mIoU / Dice | 重叠比（交并比与 `2×交集/(预测+参考)`）。 | 将水体/变化类与背景多数类分开查看。 |
| 召回率 / 误报率 / 前景占比 | 正类检出比、负类误报比、预测前景比。 | 对比预测与参考前景占比，识别退化为全判多数类。 |
| mAP@0.50 / mAP@0.50–0.95 | 检测框 IoU 0.50 及 0.50–0.95 多阈值平均精确率。 | 在验证集选定置信度下同步核对误检与漏检。 |
| MAE / RMSE / 无偏 RMSE / 平均偏差 | 平均绝对误差、均方根误差、去偏均方根误差及平均带符号误差，单位与目标一致（米或度）。 | 对比 RMSE 与无偏 RMSE 判断系统偏差。 |
| 决定系数（R²） | 相对留出均值基线的解释度。 | 负值劣于均值基线。常值目标或仅有一个有效像元时，R² 无定义。 |

四川水面变化实验完成 40 轮训练后，对冻结的东部留出区进行离线评测。模型把所有有效像元均预测为稳定，漏掉全部 8 个变化标签，变化类 F1 与 IoU 均为 0。

<a id="recover-from-common-errors"></a>

## 故障排查

| 现象 / 错误码 | 原因 | 处理方法 |
| --- | --- | --- |
| `DEVELOPER_GRANT_REQUIRED` | 启动器核验或启动时缺少开发授权，或所选整合包冲突。 | 在独立实例中选择开发整合包，并在启动器两步操作中均传入 `--authorize-geoai-dev`，或在 master_gis 提示授权时确认本次启动。 |
| 整合包切换报告 `manual-recovery-required`，原因为 `DEVELOPER_GRANT_REQUIRED` | 目标部署启动失败。回滚恢复了原先的 `gis-pack-geoai-dev` 选择，实例保持停止。 | 在**设置 → 整合包管理**中点击**重新授权并启动 GeoAI**。启动已恢复的开发包须重新授权。 |
| `SPLIT_MISMATCH` | 划分摘要缺失或变更，评估器拒绝出分。 | 恢复原始划分与测试文件，或冻结新划分重新训练后再评。 |
| GPU 训练因资源不足或租约冲突被拒 | 可用显存或内存低于申报预算，或其他作业持有租约。 | 刷新硬件盘点、缩小切片或批大小，或等待租约释放。 |
| 模型发布前训练退出 | 获批训练器未产出已核验的模型与回执。 | 查看运行状态与可用训练指标，处理报告的故障后重试。输入或资源预算变更时重新申请审批。 |
| 训练退出后 GPU 被隔离 | 退出遥测检查失败或不可用。 | 由操作员检查同卡并重新通过遥测核对解除租约。 |
| 训练监控无法打开目录 | 浏览器不支持目录访问接口。 | 使用**选择文件**载入 `metrics.jsonl`。 |
| `CONFIG` 或 `WATCHDOG_LOST` | 训练器与会话监控的 `metricsMiB` 不一致，或所需的监控不可用或已中断。 | 对齐训练器与监控的容量设置，确认监控可用后重试。 |
| `INVALID_METRICS` | 经审阅的 CPU 脚本写出了无效指标行，或 `metrics.jsonl` 超出 `metricsMiB`。 | 检查 JSON 行，将指标输出缩减至配置的容量以内。 |
| `OUTPUT_QC_FAILED` | CPU 训练器输出未通过核验，例如缺少 `metrics.jsonl` 或其大小超出 `metricsMiB`。 | 重试或采纳模型前，核对报告中的输出文件及容量。 |
| `VISION_GRAPH_REQUIRED` | 评估请求仅有权重，缺少已核验 ONNX 图。 | 指定训练回执绑定的已发布 ONNX 计算图与清单。 |
| 整合包冲突 | 即使已有开发授权，`gis-pack-workbench-all.dspack` 与 `gis-pack-geoai-dev.dspack` 仍然互斥。 | 在单独授权的实例中启用开发整合包。 |
| 阶段等待审批 | CPU 拟合、GPU 训练与离线评测均须分别审批。 | 审查并批准待运行阶段的确切输入与输出。 |

<a id="honest-boundaries-and-advanced-tips"></a>

## 运行边界与进阶导读

- **训练器与租约限制。** 视觉训练限定四种固定训练器，禁止任意 GPU 脚本。退出后确认 GPU 计算进程数为 0 且显存高于基线不超过 16 MiB，再释放租约。
- **科学适用性。** 依据独立留出误差、漏检与样本数判断能否投入应用。训练和验证指标用于模型选型。随报告保存目标单位、标签来源和空间划分。
- **可复现审阅。** 通过[工作流审批与回执](workflows.zh.md#use-the-workbench-and-confirm-the-run)检查执行记录，并用[交付归档](workflows.zh.md#deliver-engineering-and-ro-crate)追溯成果所用的输入。切片前参照[科学格式配方](domain-recipes.zh.md#scientific-formats)核对对齐情况与源元数据。
