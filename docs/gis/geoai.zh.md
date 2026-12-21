# GeoAI 硬件、训练与评估

[English](geoai.md) | 中文

`gis-geoai-lab` 用于逐调用审批的 CPU Python 实验，`gis-geoai-vision-guide` 用于视觉数据准备和驱动参数生成，`gis-geoai-tabular-ml` 用于空间分类和回归。调用这些工具前，选择并授权 GeoAI 开发包。

## 按可用硬件规划

使用 `geoai.plan_hardware` 规划精度、批大小、切片大小、内存余量和线程数。跨平台硬件顾问为 `cuda`、`rocm`、`mps` 和 `cpu` 返回 `(detected, runnableInSandbox, isolationTier)`。设备在运行时发现，可用时使用稳定的 GPU UUID。沙箱可运行状态须由工作进程探测确认。当前 GIS 沙箱提供 CPU 执行和符合条件的 CUDA 工作进程。ROCm 和 MPS 可以出现在清单中，但暂时没有可用的 GIS 沙箱工作进程。

共享的 SQLite WAL `ResourceBroker` 先估算，再预留、启动和记录心跳，最后结算或隔离。普通 GIS 作业和训练一样要预留 CPU 与内存。适配器预算约束相应的 OMP、BLAS 和 GDAL 线程数及 GDAL 缓存。获准的训练作业按 UUID 独占租用 GPU。确认进程退出后，只有该 UUID 上计算进程 PID 为零、且显存占用不超过实测基线加 16 MiB，才可释放。检查失败或无法检查时进入 `Quarantine`，保留容量直至重新核对通过。租约过期不会释放设备。参见[运行时资源配置](../../packages/gis/sandbox-runner/README.zh.md)。

## 准备数据与训练

1. 按需加载[目标检测](../../skills/skill-geoai-object-detection/SKILL.md)、[语义分割](../../skills/skill-geoai-semantic-segmentation/SKILL.md)、[双时相变化检测](../../skills/skill-geoai-change-detection/SKILL.md)、[空间表格机器学习](../../skills/skill-geoai-spatial-machine-learning/SKILL.md)或[硬件与评估](../../skills/skill-geoai-hardware-evaluation/SKILL.md)指南。开发包允许加载全部五份指南。每个配置最多向模型提供十项 skill（技能）。
2. 使用 `geoai.scaffold_vision` 或 `geoai.scaffold_tabular` 生成可审查的 CPU 准备或拟合脚本。在切片或拟合前冻结训练、验证和测试的空间分块。保留完整场景覆盖面、CRS、仿射变换和填充信息，以便回投。模板使用 JSON 和数值数组，避免 `pickle` 和 `joblib` 序列化。运行前审批确切的 CPU 脚本和输入资产。
3. 根据任务选择受审 CUDA 驱动，支持 YOLO11 目标检测、语义分割、双时相变化检测和像元回归。GPU 训练器仅接受固定驱动和获准参数。硬件建议不授予执行权限或租约。
4. 用 `training-monitor` 查看进度和硬故障。每个任务最多获得五次只读 AI 建议。采纳建议前须单独审批并另行运行。

预测高程等连续量时，调用 `geoai.scaffold_vision`，将 `task` 设为 `continuous_regression` 并提供物理单位 `unit`。至少保留四个含有效像元的空间块。CPU 脚本先隔离各块，再对连续量做双线性重采样，对掩膜做最近邻重采样。`pytorch_pixel_regression` 驱动仅用有效标签训练 `small_fcn_v1`，导出一个自包含的 opset 17 ONNX 模型。验证集的均方根误差、去偏均方根误差和损失越低越好。

输入清单、驱动配置与成果回读参见 [GeoAI Lab 参考](../../packages/gis/geoai-lab/README.zh.md)。

## 解读离线评估

离线 CPU 评估器核验 SHA-256 摘要，拒绝 pickle、可执行模型文件和 NumPy 对象数组。`staticCheck` 检查模型结构、张量数值的有限性和可用的推理路径。单独的权重无法证明精度。用开发数据选定模型后，再调用 `scoreHoldout`，用冻结的地理测试集和独立标注评分。测试标签不得参与调参。

- **目标检测。** 静态 ONNX 检查验证内嵌计算图。CPU 推理基本检查需要 ONNX Runtime。带标注的地理空间检测得分需要冻结的测试场景，并在回投后对预测结果评分。
- **分割与变化检测。** ONNX Runtime 推理得到每个像元的类别分数，评估器对照标注掩膜计算平均交并比和 F1。
- **像元回归。** 评估器以目标量的物理单位报告 RMSE、带符号偏差（预测值减标签值）和去偏均方根误差 ubRMSE。皮尔逊相关系数 R 无量纲。若任一序列为常数或样本不足，报告省略相关系数，并用 `pearsonRStatus` 说明原因。
- **空间表格机器学习。** 评估器使用导出的 JSON 参数对留出特征进行预测。分类报告准确率、宏平均 F1 和混淆矩阵，回归报告与像元回归相同的误差和相关性指标。在训练块内对照条件一致的随机交叉验证和空间交叉验证，评估泄漏风险。

栅格评分中的 `uniqueValidPixels` 排除填充和无效标签。窗口重叠时，按行、列和清单顺序取每个源像元的首次有效预测。标签冲突会阻止评分。离线评测镜像内置 ONNX Runtime，无需 PyTorch 或 scikit-learn。
