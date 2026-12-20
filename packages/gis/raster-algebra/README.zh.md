---
description: "通过显式输入有效性和掩膜，对已对齐的 GeoTIFF 波段求值和分类。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-raster-algebra

[English](README.md) | 中文

## 概述

在已对齐的 GeoTIFF 波段上计算像元表达式并分类。每次表达式计算或分类发布一个新目录，包含 `image.tif` 和核验过的 `manifest.json`。调用方提供网格、缺测值、计算范围和科学判据。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

多准则适宜性评价向 `raster.algebra` 只传 `composite`。在 `inputs` 中提供对齐的单波段米制 GeoTIFF，在 `output` 中指定新 `.tif`，在 `options` 中按输入顺序提供正权重 `weights` 和布尔数组 `costs`。至少两项非常量指标。执行器在共同有效像元上做极差归一化，对成本指标反向计分，再按权重和求加权均值。卡片显示得分范围与均值。

[配置补丁](cordis.patch.yml)默认禁用。启用时需要原生工具、本地子进程和共享栅格运行时。配置解释器绝对路径 `python`、规范化的 `trustedRoots` 以及 `maxFileBytes`、`maxCells`、`memoryBytes`、`maxTempBytes`、`timeoutMs`。GDAL 冷启动至少需要 1 GiB 虚拟地址空间。每个源文件的全部波段都计入该文件的像元限制，选中波段和掩膜的合计像元数也须满足限制。临时空间按每次引用各预留一份快照，重复路径分别计入。

`raster.algebra` 接受一至八个唯一输入 ID。表达式上限为 1024 个 UTF-8 字节、128 个 AST 节点、32 层。可使用有限数值、输入 ID、一元 `+`、`-`、`!`、算术运算 `+ - * / %`、比较、`&&`、`||`、`valid(id)` 和 `where(condition, trueValue, falseValue)`。`nodata()` 只能直接作为分支。除零和非有限算术结果使该项无效。编码溢出、整数输出含小数或有效结果与输出 NoData 冲突时会拒绝调用。

各输入可以通过 `missingValues` 声明 1 至 256 个互不重复的有限原始值。在波段掩膜、NoData 和非有限值检查之外，精确匹配的样本也视为缺测。省略该字段时只执行原有检查。缩放和阈值由调用方在表达式中指定。

`all_inputs_valid` 和 `explicit_mask` 都排除任一输入无效的像元。前者要求 `explicitMask` 为空，后者要求提供掩膜。使用 `per_input_validity` 可在空掩膜时逐波段检查整个网格，或仅检查显式掩膜内的像元。例如，`where(valid(a) && valid(b), 1, 2)` 将缺测编码为 2。直接读取缺测样本仍然得到未知值。掩膜为假或未知时始终输出 NoData。回执中的输入无效数按全网格统计，与掩膜和输出计数相互独立。

`raster.mask_reclass` 在掩膜为真的像元上按互不重叠的左闭右开区间 `[minInclusive,maxExclusive)` 赋予整数类别。无效和未命中样本输出 NoData。两个工具均要求掩膜的真、假、未知编码列表互斥且完整。掩膜中的 NoData 和非有限值均为未知。

使用授权根目录下相对 Session 工作目录的路径。拒绝绝对路径、URI/VSI、点路径分量、反斜杠、链接、非常规文件、有歧义的侧车文件和已存在的目标。发布时在已有父目录下原子创建目录。中断或发布状态不明时，重试前先检查目标和清单。


各输入波段或掩膜波段的 `path` 字段接受相对栅格路径、完整的 `gis_format_decode` 结果，或带 `artifact_kind: "geotiff"` 以及 `path` 和 `sha256`（也可放在唯一的 `files[0]` 中）的引用。发布解码栅格时使用 `.tif` 或 `.tiff` 扩展名。工作进程以源快照核对摘要，并在 `decodedSources` 记录已验证的引用和输入附带的源数据说明（`source_metadata`）。产物类型错误或摘要不匹配时，操作失败。

可选的 `memoryTierGiB` 在 `memoryBytes` 范围内为沙盒选择 1、2 或 4 GiB 内存档位。可选的 `stagingBytes` 独立于应用限额设置沙盒暂存空间配额。

<a id="understand-the-implementation"></a>

## 理解实现

两个工具分别注册并释放。一次只运行一个隔离工作进程。工作进程建立输入快照，检查坐标参考系、尺寸和仿射变换。受限解释器将表达式作为数据解析，使用 NumPy 分块计算，不执行 Python 表达式。发布前逐像元复核输出并复核源文件哈希。

运行 `/usr/bin/python3.14 -B -m unittest discover -s packages/gis/raster-algebra/tests -p test_backend.py` 执行 GDAL 测试，其中包含附许可证的公开样例。在包目录执行 `pnpm pack` 会构建工作进程所需文件和类型声明。[隔离宿主测试](tests/host.mjs)在安装宿主服务并解包插件后运行。测试读取 `GIS_OVERLAYS` 和 `GIS_SCENES` 两个目录，可将核验后的结果复制到 `GIS_RESULTS`。


<a id="dev-note"></a>
## 开发备注

无。

## 工作流执行

原生栅格代数和掩膜重分类工作进程申请一个 CPU 线程，GDAL 缓存最多 16 MiB。工作流为各栅格绑定声明坐标参考系和单位。

<a id="model-experience"></a>
## 模型体验

### 栅格计算与分类

#### What the model sees

[工具参数定义](tests/model-schema.json)描述 `raster.algebra` 和 `raster.mask_reclass` 的表达式、掩膜和输出选项。成功调用返回参数、输入标识、输出网格、类型、NoData、计数、哈希、路径和限制。科学适用性尚未验证。

#### Token effect

两个工具可见时会向请求添加固定的参数说明。每次调用追加回执，清单上限为 512 KiB。像元数组留在磁盘上。

#### KV Cache effect

回执追加到历史末尾。改变工具可见性或参数定义可能使可复用前缀从首个受影响的 token 起失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作


- 需要 Linux 下的 GDAL 和 NumPy。Windows 支持尚未验证。
- 输入须为自包含、北向上的标量 GeoTIFF，数据单位一致，且没有非默认缩放或偏移。不支持重投影、重采样、调色板及 RGB 解释、外部侧车和单位转换。
- 哈希反映核验时的文件内容。同一账户下其他进程在此后所作的修改需要单独检查。
