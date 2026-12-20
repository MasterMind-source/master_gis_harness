# GeoAI 硬件、训练与评估

[English](geoai.md) | 中文

`gis-geoai-lab` 用于逐调用审批的 CPU Python 实验，`gis-geoai-vision-guide` 用于视觉数据准备和驱动参数生成，`gis-geoai-tabular-ml` 用于空间分类和回归。调用这些工具前，选择并授权 GeoAI 开发包。

## 按可用硬件规划

使用 `geoai.plan_hardware` 规划精度、批大小、切片大小、内存余量和线程数。跨平台硬件顾问为 `cuda`、`rocm`、`mps` 和 `cpu` 返回 `(detected, runnableInSandbox, isolationTier)`。设备在运行时发现，可用时使用稳定的 GPU UUID。沙箱可运行状态须由工作进程探测确认。当前 GIS 沙箱提供 CPU 执行和符合条件的 CUDA 工作进程。ROCm 和 MPS 可以出现在清单中，但暂时没有可用的 GIS 沙箱工作进程。

共享的 SQLite WAL `ResourceBroker` 先估算，再预留、启动和记录心跳，最后结算或隔离。普通 GIS 作业和训练一样要预留 CPU 与内存。适配器预算约束相应的 OMP、BLAS 和 GDAL 线程数及 GDAL 缓存。获准的训练作业按 UUID 独占租用 GPU。确认进程退出后，只有该 UUID 上计算进程 PID 为零、且显存占用不超过实测基线加 16 MiB，才可释放。检查失败或无法检查时进入 `Quarantine`，保留容量直至重新核对通过。租约过期不会释放设备。参见[运行时资源配置](../../packages/gis/sandbox-runner/README.zh.md)。

## 准备数据与训练

1. 按需加载[目标检测](../../skills/skill-geoai-object-detection/SKILL.md)、[语义分割](../../skills/skill-geoai-semantic-segmentation/SKILL.md)、[双时相变化检测](../../skills/skill-geoai-change-detection/SKILL.md)、[空间表格机器学习](../../skills/skill-geoai-spatial-machine-learning/SKILL.md)或[硬件与评估](../../skills/skill-geoai-hardware-evaluation/SKILL.md)指南。开发包允许加载全部五份指南。每个配置最多向模型提供十项 skill（技能）。
2. 使用 `geoai.scaffold_vision` 或 `geoai.scaffold_tabular` 生成可审查的 CPU 准备或拟合脚本。在切片或拟合前冻结训练、验证和测试的空间分块。保留完整场景覆盖面、CRS、仿射变换和填充信息，以便回投。模板使用 JSON 和数值数组，避免 `pickle` 和 `joblib` 序列化。运行前审批确切的 CPU 脚本和输入资产。
3. 在 CUDA 上训练视觉模型时，选择经过审查、可参数化的 YOLO11 检测、PyTorch 语义分割或双时相变化检测驱动，并固定兼容运行时。缺少已验证的硬件 MIG 时禁止任意 GPU 脚本。标准 GPU 入口只接受获准的驱动参数和成果。硬件建议不授予租约或执行权限。
4. 使用适配任务的 `training-monitor` 查看进度、指标和硬故障。每个任务最多获得五次只读 AI 建议。通过单独审批的运行应用建议的改动。

输入清单、驱动配置与成果回读参见 [GeoAI Lab 参考](../../packages/gis/geoai-lab/README.zh.md)。

## 解读离线评估

离线评估器使用可信发布摘要读取内嵌图的静态 ONNX、具名且数值有限的 `safetensors` 或结构化 JSON。它拒绝基于 pickle 的序列化及可执行序列化，运行在独立且禁网的 CPU 镜像中。

- **目标检测。** 静态 ONNX 检查验证内嵌计算图。CPU 推理基本检查需要 ONNX Runtime。带标注的地理空间检测得分需要冻结的测试场景，并在回投后对预测结果评分。
- **分割与变化检测。** Safetensors 回读检查张量名称、偏移、大小、数据类型及数值有限性，并单独检查视觉验证 JSON。重建模型和对标注掩膜评分需要匹配的模型代码与推理依赖。
- **空间表格机器学习。** JSON 回读检查权重有限性、结构及随附指标。常数基线可在没有 scikit-learn 的环境中运行。拟合可选的 scikit-learn 估计器需要预置兼容 CPU 环境。评估空间泛化和泄漏需要地理留出数据，并与随机交叉验证对比。

各预置镜像的依赖有所不同。离线评估镜像提供 ONNX Runtime，但没有独立的 ONNX 检查器、PyTorch 或 scikit-learn。基本运行检查或结构检查通过，只确认相应的回读行为。预测质量应使用独立留出的标注数据评估。
