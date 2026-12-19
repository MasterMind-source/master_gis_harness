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

插件包默认禁用。将 `workspaceRoot` 设为已存在 `assets/` 和 `runs/` 目录的规范绝对路径，给 `inputBytes`、`outputBytes`、`stdoutBytes`、`memoryBytes` 和 `timeoutMs` 配置正整数。预算应计入脚本和元数据。使用可信私有工作区和[沙箱执行器](../sandbox-runner/README.zh.md)。将 [Python 依赖](python/requirements.txt) 装入 CPU 镜像，或在 Linux 上指定工作区之外可信的只读依赖专用目录 `depsRoot`。禁止挂载凭据和通用项目目录。

人工核对脚本原文、目的地和数据后，可信宿主调用 `ctx.get('gisGeoaiReview').approveOnce(session, { expId, script, inputs })`。每项输入包含相对路径 `path`（位于 `assets/` 下）及小写 SHA-256 摘要 `sha256`。支持独立的 TIFF、PNG、JPG、CSV、JSON、GeoJSON、NPY 或 NPZ 文件。无需数据可传空数组。每次复核都替换当前活动会话待用的随机数和凭证。安装包括 `gis-pack-workbench-all` 在内的任何包均不授予执行权。

用同一组字段调用 `geoai.run_python`，将 `device` 设为 `cpu`，附上返回的 `nonce` 和 `approval`。匹配的凭证在启动前消费，失败后重试仍需重新复核。脚本可见只读的 `/input/assets/`、私有的 `/tmp` 和可写的 `/output`，网络禁用。仅执行可信脚本，工具参数中避免出现秘密。

平铺写入 `/output/eval-predictions.json` 或 `/output/checkpoints-weights.safetensors` 等文件。宿主去掉前缀并按 `runs/<expId>/{scripts,config,metrics.jsonl,checkpoints,eval}` 发布，附带 `manifest.json` 和 `receipt.json`。可选指标文件每行只含非负整数 `step`、指标标识符 `name` 和有限数值 `value`。未提供时写入完成记录。宿主核验摘要和结构，脚本生成的数值和检查点仍按不可信数据处理。

<a id="spatial-workflows"></a>
## 空间工作流程

从包内 `python/` 目录或直接在沙箱里导入 `gis_geoai_kit`。将所有样本的完整足迹统一到米制投影坐标系后传给 `spatial_block_split`。拟合前冻结包含隔离区的清单。保留 GDAL 仿射参数、源窗口和左上右下四向填充。默认按像素角点投影，使用像素中心时正反变换均设 `center=True`。

可按项目修改[目标检测](skills/yolo-object-detection.md)、[语义分割](skills/semantic-segmentation.md)、[变化检测](skills/change-detection.md)和[空间机器学习](skills/spatial-machine-learning.md)指南。

<a id="dev-note"></a>
## 开发备注

使用固定的本地 Fedora CPU 镜像、uv CPython 3.12.13 和 `docker/gis-oci-gpu/wheels.txt` 中的缓存包。`GIS_GPU_SPATIAL` 指向 CPython 3.12 空间依赖目录。将 PyPI 上的 Ultralytics 和 Ultralytics THOP 两个轮包缓存到 `~/.cache/gis-oci-gpu/v7`，或用 `GIS_GPU_WHEELHOUSE` 指定其目录。`wheels.txt` 中的 SHA-256 对应完整的 `.whl` 文件或 uv 已解包的 `RECORD` 文件。离线探针核对 CUDA 和依赖版本，用包内 YAML 初始化 YOLO11n，不下载权重。运维人员从仓库根目录运行 `docker/gis-oci-gpu/build.sh OUTPUT_DIRECTORY`，审查并固定镜像 ID 和训练器摘要。

使用 `./trainer` 的 `approvedTrainer`，传入调度服务的 `batches`、监控参数和私有目录。默认线性任务按 UUID v4在独占的 0700 子目录提供 `train.json`，每行样本为四个数值特征与一个二元标签组成的数组，文件为 JSON 数组。固定 FP32 线性分类器训练 20 轮，仅在显存回落、上下文消失后发布 `published/`。显存软上限取配置值、7680 MiB 和空闲量减 512 MiB 的最小值。独立评测调用[监护器](../sandbox-runner/host/gpu.py)的 `evaluate`，只给 CPU 容器传入测试样本和单个 safetensors 张量。

检测任务在宿主和请求中固定 `reviewedGpu.image` 与 `reviewedGpu.yolo_detect` 对应的镜像和训练器摘要。在 0700 的 UUID v4 目录准备独立的 `train/`、`val/` 平铺目录。每个目录最多 256 张方形 RGB PNG，合计上限 512 MiB。文件主名限 1–96 位 ASCII 字母、数字、下划线或短横线。每图配同名 `.txt`，每行写 `0 cx cy w h`，坐标按填充后尺寸归一化，空窗保留空文件。按文件名字典序拼接文件名、NUL、文件 SHA-256 小写十六进制值和 LF，再计算整体 SHA-256。冻结各分区摘要并在宿主独立保存。

设置 `detection` 的 `size`（128、256、512、640 或 1024）、`epochs`（1–500）、`confidence`（0.001–1）、`trainSha256`、`valSha256` 和 `pretrained`。默认实验显式传 `false`，从内置 YAML 初始化。复用骨干时传受审 YOLO11n 状态字典的 SHA-256。宿主根目录下的 `pretrained/yolo11n.safetensors` 必须匹配同目录唯一 `.json` 文件中的 `sha256`、HTTPS 来源 `url` 和 `license` 记录。运维独立核准的记录数组位于 `/var/tmp/gis-oci-gpu-0/backbones.json`。禁用下载及 pickle。

固定训练器逐图训练，按验证窗 mAP@0.50:0.95 最高值选轮次，同分取最后一轮。`published/result.json` 记录 `best.safetensors`、固定 opset 17 的 `best.onnx` 和 `metrics.jsonl` 的摘要。保留发布摘要，仅在验证集确定置信度阈值。按[冒烟样例](tests/yolo_smoke.py)调用 `gpu.evaluate_yolo(model, model_sha256, test, test_sha256, confidence)`。独立 CPU 镜像仅只读挂载已核验 ONNX 和冻结测试目录。每窗最多取分数最高的 300 个候选进入拼合。

测试目录包含单景 PNG 窗、源像素网格原始多边形 `truth.json`（标签字符串 `0`、得分 1）和 `scene.json`。后者包含 GDAL 顺序的 `affine`、米制投影的整数 `epsg` 及 `tiles` 数组。逐窗记录 `file,col,row,width,height,padding_trbl`，宽高为有效尺寸，填充顺序为上右下左。评测独立报告控制点最大误差、同类 IoU ≥ 0.50 的中心误差和两项 mAP。没有匹配时中心误差为空，精度验收返回 `BLOCKED`。

运行本包的 `bundle` 后执行 `node --test tests/native.test.mjs`。需要时用 `GEOAI_TEST_DEPS` 指定隔离 CPU 依赖目录。在具备 Python 依赖及 GDAL 绑定的环境中执行 `PYTHONPATH=python python3 -B -m unittest discover -s tests -v` 复核独立控制点。

<a id="model-experience"></a>
## 模型体验

<a id="offline-python-experiments"></a>
### 离线 Python 实验

<a id="what-the-model-sees"></a>
#### 模型可见内容

工具返回 `gis.receipt.v2` 清单引用、核验文件数及交付卡片。结果不含脚本标准输出。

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
