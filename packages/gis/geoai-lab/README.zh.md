---
description: "离线执行单独复核的 Python 实验并核验产物。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-geoai-lab

[English](README.md) | 中文

## 概述

在隔离的 GIS 工作区内用 CPU 运行一次经过复核的 Python 脚本。插件核验全部文件字节后发布清单和回执。

## 目录

- [用法](#usage)
- [空间工作流程](#spatial-workflows)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

自由 GPU 脚本会返回 `BLOCKED_NO_HW_VRAM_ISOLATION`。使用受信任的宿主 `approvedTrainer`，通过 `--include-dev --authorize-geoai-dev` 启动并取得单次批准。保持原始 GPU 直通关闭。

插件包默认禁用。将 `workspaceRoot` 设为已存在 `assets/` 和 `runs/` 目录的规范绝对路径，给 `inputBytes`、`outputBytes`、`stdoutBytes`、`memoryBytes` 和 `timeoutMs` 配置正整数。预算应计入脚本和元数据。使用可信私有工作区和[沙箱执行器](../sandbox-runner/README.zh.md)。将 [Python 依赖](python/requirements.txt) 装入 CPU 镜像，或在 Linux 上指定工作区之外可信的只读依赖专用目录 `depsRoot`。禁止挂载凭据和通用项目目录。

人工核对脚本原文、目的地和数据后，可信宿主调用 `ctx.get('gisGeoaiReview').approveOnce(session, { expId, script, inputs })`。每项输入包含相对路径 `path`（位于 `assets/` 下）及小写 SHA-256 摘要 `sha256`。支持独立的 TIFF、PNG、JPG、CSV、JSON、GeoJSON、NPY 或 NPZ 文件。无需数据可传空数组。每次复核都替换当前活动会话待用的随机数和凭证。安装包括 `gis-pack-workbench-all` 在内的任何包均不授予执行权。

审核者可传入完整的 `gis_format_decode` 收据或简写 `geotiff`、`geoparquet` 或 `parquet` 引用。执行时只传路径会沿用审核时绑定的摘要。主机核验 SHA-256，并在 `decodedSources` 中记录解码引用。脚本审核同时绑定所选 `image`、可选的 `memoryTierGiB`（1、2 或 4）和 `stagingBytes`。Parquet 输入使用固定的本地镜像 `gis-oci-sci:v9`（`image: sci`）及其自带 Python 包。使用获准的实验算子时，调用 `gis_extension_run_operator` 并传入其公布的能力标签，例如 `geoai.lab`。

用同一组字段调用 `geoai.run_python`，将 `device` 设为 `cpu`，附上返回的 `nonce` 和 `approval`。匹配的凭证在启动前消费，失败后重试仍需重新复核。脚本可见只读的 `/input/assets/`、私有的 `/tmp` 和可写的 `/output`，网络禁用。仅执行可信脚本，工具参数中避免出现秘密。

平铺写入 `/output/eval-predictions.json` 或 `/output/checkpoints-weights.safetensors` 等文件。宿主去掉前缀并按 `runs/<expId>/{scripts,config,metrics.jsonl,checkpoints,eval,holdout}` 发布，附带 `manifest.json` 和 `receipt.json`。可选指标文件每行只含非负整数 `step`、指标标识符 `name` 和有限数值 `value`。未提供时写入完成记录。宿主核验摘要和结构，脚本生成的数值和检查点仍按不可信数据处理。

<a id="spatial-workflows"></a>
## 空间工作流程

使用 `--include-dev --authorize-geoai-dev` 授权后，Web 聊天中的模型可检查硬件并请求表格和视觉方案。宿主通过 `approveOnce` 逐次批准受审 CPU 脚本，核对建议参数和冻结输入后调用 `approvedTrainer(host).run(config, experimentId, signal)` 进行视觉训练，再单独调用 `scoreHoldout`。只有宿主能调用 `./trainer` 的训练和评分入口。`geoai.plan_hardware` 使用实时沙箱观测，也接受供离线规划使用的显式 `HardwareProfile`。它报告 CUDA、ROCm、MPS 和 CPU 的检测状态、沙箱可运行性和隔离等级，并分别给出 CPU 和 GPU 的精度、批量、梯度累积、瓦片、线程和内存余量建议。训练器仅接受受审 GPU 驱动，拒绝用户脚本。每次经 `geoai.run_python` 运行 CPU 脚本都需要单独复核。 硬件计划为 CPU 实验提供审核执行设置和获准的 `geoai.lab` 算子路由。

规划策略用 `genericOciGpuProbe` 报告通用沙箱探测状态，用 `approvedDirectUuidTrainer` 报告受审 CUDA 训练路径的状态。即使未观察到物理 GPU UUID 有租约冲突，训练器仍须核验租约、遥测、固定镜像和驱动。两项状态均仅供规划参考。

`geoai.scaffold_vision` 生成 CPU 准备脚本，并在 GPU 符合条件时提供受审驱动的参数。审核设置 `cpuPrep.sandbox` 默认选择科学计算镜像，并包含请求中指定的内存和暂存限额。默认输入 `assets/vision.json` 包含米制投影 `crs` 和 `scenes`。目标检测、分割和变化检测任务每景提供 `id`、GDAL 顺序的 `affine`，以及一个数值 NPY 路径组成的 `rasters`。变化检测使用两个配准后的路径。检测样本提供带 `label` 和源图像像素多边形 `geometry` 的 `objects`。分割和变化检测提供对齐的整数 NPY `mask`，以 `-1` 标记忽略像素。变化标签为 0 和 1。脚本先按整景足迹划分，再输出 JSON 瓦片窗口、标签和质检结果。驱动清单仅含训练和验证瓦片。检测拼接评分用于核对标签往返。这三个驱动支持导出 ONNX、具名且值有限的 safetensors，或仅输出 JSON 指标。

像元回归使用 `task` 值 `continuous_regression`，须声明目标物理单位 `unit`。每景提供 `id`、正北朝上的参考网格（`affine`、`width`、`height`）、有序的 `rasters` 和一个 `labels` 网格。每个栅格及标签分别指定 NPY 的 `path`、GDAL `affine` 和可选的 `nodata`。可选的二值 `mask` 与标签网格对齐。使用统一的米制投影坐标系，至少保留四个有效空间块。CPU 脚本先排除跨块的原始像元，再在各块内独立插值。

`geoai.scaffold_tabular` 生成 CPU 分类或回归脚本。默认输入 `assets/tabular.json` 声明米制投影 `crs` 和 `samples`。每个样本包含 `id`、GeoJSON `geometry` 和存放数值特征与目标列的 `properties`。回归目标须为有限数值，分类目标须统一使用非空字符串或整数。默认使用常数基线，CPU 环境具备 `scikit-learn` 时可以选择线性模型。设置 `folds` 后，脚本在至少四个非空训练块上用相同的训练样本、种子和折数比较随机与空间交叉验证。测试标签不参与拟合或验证。脚本导出 JSON 指标和模型参数，线性模型还包含特征缩放参数和系数。

表格计划也接受带几何和米制投影坐标系元数据的 GeoParquet，或带显式 `coordinates.x`、`coordinates.y` 和 `coordinates.crs` 的 Parquet。输入需包含 `id`、特征及目标列。计划核验解码引用，为 Parquet 或 scikit-learn 选择 `sci`，并返回待审核的沙箱字段。算子路由给出 `gis_extension_run_operator` 和 `geoai.tabular_ml` 能力标签。

两个工具都支持指定 `assets/` 下的其他 JSON 输入路径以及空间块尺寸、缓冲距离和随机种子。复核时提交脚本原文、输入 JSON 和全部引用资产。模板在加载空间库或机器学习库前限制原生线程，结果使用结构化 JSON，无需序列化 Python 对象。

从包内 `python/` 目录或直接在沙箱里导入 `gis_geoai_kit`。将所有样本的完整足迹统一到米制投影坐标系后传给 `spatial_block_split`。拟合前冻结包含隔离区的清单。保留 GDAL 仿射参数、源窗口和左上右下四向填充。默认按像素角点投影，使用像素中心时正反变换均设 `center=True`。

可按项目修改[目标检测](skills/yolo-object-detection.md)、[语义分割](skills/semantic-segmentation.md)、[变化检测](skills/change-detection.md)和[空间机器学习](skills/spatial-machine-learning.md)指南。

<a id="dev-note"></a>
## 开发备注

使用固定的本地 Fedora CPU 镜像、uv CPython 3.12.13 和 `docker/gis-oci-gpu/wheels.txt` 中的缓存包。`GIS_GPU_SPATIAL` 指向 CPython 3.12 空间依赖目录。将 PyPI 上的 Ultralytics 和 Ultralytics THOP 两个轮包缓存到 `~/.cache/gis-oci-gpu/v7`，或用 `GIS_GPU_WHEELHOUSE` 指定其目录。`wheels.txt` 中的 SHA-256 对应完整的 `.whl` 文件或 uv 已解包的 `RECORD` 文件。离线探针核对 CUDA 和依赖版本，用包内 YAML 初始化 YOLO11n，不下载权重。运维人员从仓库根目录运行 `docker/gis-oci-gpu/build.sh OUTPUT_DIRECTORY`，审查并固定镜像 ID 和训练器摘要。

使用 `./trainer` 的 `approvedTrainer`，传入私有根目录、权限为 0700 的 UUID v4 实验子目录、调度服务的 `batches` 和监控参数。宿主与请求的 `trainerSha256` 必须一致。[驱动目录](src/driver-registry.ts)列出可用模型。规划结果不授予执行权限。

确定性 CPU 训练使用 `APPROVED_CPU_TRAINER`、目录中 `linear_binary` 的摘要和正整数 `cgroupRamBytes`。`driver` 包含 `id`（`linear_binary`）、`epochs`（1–500）和 `trainSha256`。`train.json` 是样本数组，每行依次为四个有界数值特征和一个二元标签。CPU 工作进程输出 JSON 权重和损失记录。

CUDA 视觉训练固定 `reviewedGpu.image` 和 `reviewedGpu.vision`，按[监控策略和示例](tests/vision-smoke.mjs)配置。将脚手架的 `id`、`task`、`framework`、`backbone`、`backend`、物理 GPU 的 `uuid`、`precision`、`batchSize`、`tileSize`、`seed`、`vramBudgetMiB`、`tileManifest` 和 `exportFormat` 放入 `driver`。补充 `epochs`、优化器更新次数上限 `maxSteps`、记录 `eval/vision-fit.json` SHA-256 的 `manifestSha256`及清单中的 `splitSha256`。用 `assetSha256` 提供所有训练和验证资产的摘要，像元回归还需包含 `eval/val-windows.json`。文件按相对路径放入实验目录。监护器拒绝额外路径，只挂载私有副本。显存软预算不能超过 `nvmlLimitBytes`，实际额度以实时空闲显存为上限。

`pytorch_pixel_regression` 使用固定的 `backbone` 值 `small_fcn_v1`、目标单位 `unit` 和带掩膜的损失函数（默认 `huber`，可选 `l1` 或 `mse`）。建议从 256 × 256 切片、`batchSize` 为 1、`gradAccumSteps` 为 4 和 FP16 自动混合精度（AMP）开始。必须启用 AMP，使用 BF16 需要设备支持。六个 `eval/{train,val}-{rasters,labels,mask}.npy` 文件分别保存有限的 float32 特征 [N,C,H,W]、float32 标签和 uint8 二值掩膜 [N,H,W]。训练器跳过空窗口，每次更新时各有效像元等权。训练集和验证集都必须有有效标签。验证和留出评分按 ID、行、列及窗口顺序，为每个源像元取首次有效预测。重叠处的有效标签必须一致。监控器在完整趋势窗口内检查 `val_rmse`、`val_ubrmse` 和 `val_loss`。任一指标相对上升达到 `minGain` 时提示发散，三项指标均未达到该改善幅度时提示停滞。每轮同时记录验证 MAE、目标有变异时的 R²，以及选用 Huber 损失时的验证 Huber 值。

目标检测、分割和变化检测设置 `gradientAccumulation`，每期影像使用一个或三个通道，工作进程将无符号 8 位样本缩放到 [0, 1]。`yolo11` 使用类别为 `0` 的多边形。`pytorch_segmentation` 和 `pytorch_change_detection` 使用二值掩膜，忽略 -1。变化检测要求两期影像对齐。这两类任务的验证平均精度按前景分数分 256 档计算，检测任务计算 IoU 阈值 0.50 至 0.95 的框 mAP。模型从随机权重开始训练。缺依赖时返回 `BACKEND_UNAVAILABLE`，错误原因中包含运行时证据。

显式驱动在 `published/manifest.json` 记录文件大小和 SHA-256。本地 `gis.receipt.v2` 回执把核验后的文件数绑定到清单摘要。训练证据与 Session 工具回执分开保存。像元回归仅导出一个模型 `published/model.onnx`。该自包含的 opset 17 计算图只有一个 [1,1,H,W] 输出。工作进程在发布前对照 PyTorch 核验 CPU 推理结果。

省略 `driver` 时沿用镜像内的固定 GPU 入口。默认 FP32 线性分类器读取 `train.json`，训练 20 轮。独立评测调用[监护器](../sandbox-runner/host/gpu.py)的 `evaluate`，只给 CPU 容器传入测试样本和单个 safetensors 张量。

静态检查从 `./trainer` 调用 `evaluatePublishedArtifact`，传入任务、可信根目录、模型及可选表格指标的 SHA-256 引用。`static_only` 报告涵盖结构、数值有限性和可用的回读结果，无法据此判断预测精度。

模型选定后，从 `./trainer` 调用 `scoreHoldout`，提供可信根目录 `root`、模型引用 `model`（`path` 和 `sha256`）、`task`、`unit` 和 `holdout`。像元回归应保留 CPU 准备阶段已核验的 `eval/vision-holdout.json`。该清单提供后三个字段，并绑定同一根目录下的 `holdout/split.json` 及同目录的 `rasters.npy`、`labels.npy`、`mask.npy`、`windows.json`。所有视觉任务都要传入 ONNX 摘要，并单独提供指向 `published/manifest.json` 的 `manifest` 引用，摘要取自训练回执。清单将计算图摘要与 `splitSha256` 绑定。离线 CPU 评估器逐一核验摘要，每个重叠有效像元只计一次。仅提供权重时返回 `VISION_GRAPH_REQUIRED`。连续像元评分另外报告 MAE、R² 和 CPU 推理提供方。目标值恒定或只有一个有效像元时，R² 为空。

表格评分需提供 JSON 模型、`objective`、原始 `eval/tabular-splits.json` 文件，以及按 `split.test` 排列的留出特征与标签。特征列顺序须与模型一致。提供配对交叉验证指标可获得 `spatialLeakageDelta`。分类使用单位 `1`。模型和开发集指标都记录 `splitSha256`。训练划分摘要缺失或不匹配时，表格和视觉评分均返回 `SPLIT_MISMATCH`。`holdout_scored` 报告将评分与模型及全部提交的测试文件摘要绑定。

使用 `yolo11` 时，向 `scoreHoldout` 提供任务 `object_detection`、单位 `1`、在验证集上选定的 `confidence`（0.001–1）、`published/model.onnx` 和训练回执绑定的清单。`holdout` 中的 `split` 引用原始 `holdout/split.json`，`test` 引用独立冻结的平铺目录 `test`，目录摘要算法和场景格式见下文。准备边长为 128、256、512、640 或 1024 像素的 RGB PNG 方形瓦片。`scene.json` 的 `id` 必须等于测试集唯一的场景 ID。窗口可提供准备清单中按左上右下排列的 `padding` 或 `padding_trbl`，二选一。CPU 评估器使用 `images` 输入和 `boxes` 输出。评分保留两项 mAP、中心误差 P95（像素）、匹配和漏检数及原始 `PASS` 或 `BLOCKED` 结论。

使用独立的固定检测入口时，在宿主和请求中固定 `reviewedGpu.image` 与 `reviewedGpu.yolo_detect` 对应的镜像和训练器摘要。在 0700 的 UUID v4 目录准备独立的 `train/`、`val/` 平铺目录。每个目录最多 256 张方形 RGB PNG，合计上限 512 MiB。文件主名限 1–96 位 ASCII 字母、数字、下划线或短横线。每图配同名 `.txt`，每行写 `0 cx cy w h`，坐标按填充后尺寸归一化，空窗保留空文件。按文件名字典序拼接文件名、NUL、文件 SHA-256 小写十六进制值和 LF，再计算整体 SHA-256。冻结各分区摘要并在宿主独立保存。

设置 `detection` 的 `size`（128、256、512、640 或 1024）、`epochs`（1–500）、`confidence`（0.001–1）、`trainSha256`、`valSha256` 和 `pretrained`。默认实验显式传 `false`，从内置 YAML 初始化。复用骨干时传受审 YOLO11n 状态字典的 SHA-256。宿主根目录下的 `pretrained/yolo11n.safetensors` 必须匹配同目录唯一 `.json` 文件中的 `sha256`、HTTPS 来源 `url` 和 `license` 记录。运维独立核准的记录数组位于 GPU 运行时根目录的 `backbones.json`。禁用下载及 pickle。

固定训练器逐图训练，按验证窗 mAP@0.50:0.95 最高值选轮次，同分取最后一轮。`published/result.json` 记录 `best.safetensors`、固定 opset 17 的 `best.onnx` 和 `metrics.jsonl` 的摘要。保留发布摘要，仅在验证集确定置信度阈值。按[冒烟样例](tests/yolo_smoke.py)调用 `gpu.evaluate_yolo(model, model_sha256, test, test_sha256, confidence)`。独立 CPU 镜像仅只读挂载已核验 ONNX 和冻结测试目录。每窗最多取分数最高的 300 个候选进入拼合。

测试目录包含单景 PNG 窗、源像素网格原始多边形 `truth.json`（标签字符串 `0`、得分 1）和 `scene.json`。后者包含 GDAL 顺序的 `affine`、米制投影的整数 `epsg` 及 `tiles` 数组。逐窗记录 `file,col,row,width,height,padding_trbl`，宽高为有效尺寸，填充顺序为上右下左。评测独立报告控制点最大误差、同类 IoU ≥ 0.50 的中心误差和两项 mAP。没有匹配时中心误差为空，精度验收返回 `BLOCKED`。

运行本包的 `bundle` 后执行 `node --test tests/native.test.mjs`。需要时用 `GEOAI_TEST_DEPS` 指定隔离 CPU 依赖目录。在具备 Python 依赖及 GDAL 绑定的环境中执行 `PYTHONPATH=python python3 -B -m unittest discover -s tests -v` 复核独立控制点。

<a id="model-experience"></a>
## 模型体验

<a id="offline-python-experiments"></a>
### 离线 Python 实验

<a id="what-the-model-sees"></a>
#### 模型可见内容

工具返回 `gis.receipt.v2` 清单引用、核验文件数及交付卡片。结果不含脚本标准输出。指南返回结构化的硬件推荐或实验方案。实验方案包含可供复核的 CPU Python 脚本、空间划分设置、任务指标和对应的按需技能名称。

<a id="token-effect"></a>
#### 令牌影响

每次调用包含源码和输入摘要。脚本宜聚焦单个实验。

<a id="kv-cache-effect"></a>
#### KV 缓存影响

启用后工具定义加入工具集。每次复核使用新随机数。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 发布或清理结果不确定时，先检查工作区和运行环境再重载。已有目的地不会被替换。Linux 进程地址空间上限无法限制整个进程树的总内存或磁盘用量。
- 独立的 `./trainer` 接口描述 `APPROVED_TRAINER_SOFT_BUDGET`。自由 GPU 代码返回 `BLOCKED_NO_HW_VRAM_ISOLATION`。CPU 工具不进行 GPU 训练或加载模型权重。
- 每次拼合同一源网格的预测，复核接壤地物的共边合并结果。空间库计分器只接受 JSON 检测记录，对每个真值类别使用 101 个召回水平。逐图计分并注明汇总方法。
