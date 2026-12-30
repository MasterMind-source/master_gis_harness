---
description: "原生侧栏中经鉴权、有限界的只读 GIS 缩略图。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-data-preview

[English](README.md) | 中文

## 概述

两个 GIS 配置档均可在会话侧栏预览 PNG、JPEG、GeoPackage、GeoJSON、FlatGeobuf 和 GeoTIFF。对于已声明 CRS 的小型 GeoPackage，可平移、缩放、切换图层显隐、查看属性，并对比 CRS 相同的文件。

矢量地图的控件位于地图上方，图层控件在窄面板中自动换行。属性表提供横向滚动提示。

两个对比面板、栅格直方图和 QGIS 状态徽章随工作台主题更新。图层颜色由数据色带决定。[地图样式详情](../../../docs/gis/visualization-studio.zh.md#map-selection-and-visual-review)

可查看来自二维地图、三维查看器或 QGIS 的选区，参考建议问题撰写提示。即使地图为对比而重投影，建议问题也使用所选矢量图层的源坐标系。点击**添加选择到对话**将选区加入草稿，并查看剩余有效时间。切换数据集或矢量图层会清除 FID 定位范围。

## 目录

- [Configuration](#configuration)
- [Implementation](#implementation)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

## Configuration

复合收据可为 GeoPackage 和 TIFF 预览关联来源。独立图册可直接用离线浏览器打开。

在 Web 配置档的 Bundle 列表中加入 `@deepseek-ai/dsh-gis-data-preview`。其补丁会挂载 Typert 提供者和原生右侧边栏客户端。两个内置 GIS 配置档均包含此 Bundle。可用 `GIS_BACKEND_PYTHON` 指定在隔离模式（`-I`）下可导入 Pillow、NumPy 和 GDAL/OGR 的绝对 Python 路径，可用 `GIS_WORKSPACE_ROOT` 指定允许 Session 使用的规范化绝对工作区根目录。默认使用 `/usr/bin/python3` 和启动目录。

使用 `selectionPolicy.maxDetailFeatures` 将每页详情限制为 1–32 个要素（默认 8 个），使用 `selectionPolicy.maxDetailAttributes` 将每个要素的详情限制为 1–24 个属性（默认 6 个）。

预览对已识别的错误提供英文或中文提示。`RESOURCE_BUSY` 提示检查活动租约。`RUNTIME_FAILED`、`OCI_ENGINE_MISSING` 或 `PROCESS_FAILED` 等错误提示管理员检查配置或日志。遇到 `CLEANUP_FAILED` 或 `OUTCOME_UNKNOWN`，先核实清理及租约状态，再决定是否重试。

## Implementation

矢量选区过大时，宿主会附上摘要。在同一预览中点击“从第几个要素起添加详情”，可为后续每页签发新凭据并将其加入草稿。GIS 上下文桥按 `selectionTurnBytes` 同时限制单条附件和整轮选区。选区过期后，从输入框移除已过期的附件，再在预览中点击“清除并重选”。发送时宿主重新核对文件哈希与工作区版本。三维查看器以米为单位回传局部坐标，保留三位小数。

读取三维预览文件前后，宿主都会核对会话当前的 Agent 和工作区。宿主先查询该 Agent 已激活的查看器，再查询其保留的预设。授权发生变化时拒绝交付。

在 [QGIS Studio](../qgis-studio/README.zh.md) 渲染后，打开同一会话中的 `.qgz` 或 `.qgs`，查看当前地图和最近的拾取结果。侧栏调用 `verifiedQgisPick` 核对沙箱窗口、加载凭据、帧序号、版本、可见图层和数据摘要。点击“添加选择到对话”后，宿主会在签发凭据和发送时核对工程及要素 ID。若工程或数据有变，请重新渲染并拾取。

选择图层后可调整色带、分类和不透明度。矢量图层支持应用或清除筛选表达式，并显示匹配要素数。可在支持排序的属性表内切换要素的选中状态，也可在地图上单击或拖框来替换当前可见矢量图层的选择。属性表可仅显示已选要素。宿主在转发操作前核对工程路径和显示帧，并在编辑或选择成功后按当前范围重绘。样式和筛选在工程保存前即在 Studio 中生效。

Session 所有者可在工程选择器中打开和切换工作区内获准使用的工程。标题区域显示当前版本与未保存状态，点击“保存工程”发布当前编辑。展开“打印布局”可查看布局、调整元素并刷新预览。Studio 在中断后发现草稿时，横幅显示草稿版本、更新时间和操作数。与已保存工程匹配的草稿可恢复或丢弃。对应旧版工程的草稿可丢弃。

桌面和输入请求必须由已认证的所有者页面直接发起。宿主先检查工作区是否在部署根目录内，再由 Studio 核验当前会话和调用者，通过后才转发请求。

会话中有隔离桌面、控制活动或紧急停止状态时，桌面助手才会显示。此后若检查状态时与 Studio 失联，助手会提示错误并移除审批控件。紧急停止仍可针对上次确认的桌面代次执行。请求被拒绝或租约失效时，助手会清除该目标。

新打开的工程没有已渲染地图或同坐标系布局图框时，Studio 会用保存的地图范围或图层全图范围渲染。使用“设置地图范围”可查看其他范围。

`gisDataPreview.preview` 使用经鉴权的 `workspaceFileScope` 查找，不接受客户端自定根目录。读取同时受部署和 Session 根目录约束。宿主从卷根目录逐级排查符号链接，按完整精度比较路径与已打开句柄的设备和文件标识。Windows 预览容器使用沙箱的 2 GiB 内存上限。限界内存读取后生成独立、权限为 0600 的私有临时快照；成功、拒绝、取消及渲染失败后均移除快照。存在 GeoPackage 事务附属文件时拒绝读取。

静态缩略图的输入上限为 16 MiB，图片上限为 1600 万像素，GeoTIFF 仅支持 GTiff 驱动和 1–32 个波段，GeoPackage 上限为 8 层、2000 要素、40000 顶点。多层数据须有已知且一致的 CRS。渲染限时 10 秒，标准输出上限 1 MiB，标准错误上限 8 KiB，输出 PNG 上限 512 KiB，缩略图不超过 960 × 640。每个服务的缩略图和数据集请求共用 4 个并发 worker 名额和 64 个排队名额。队列满时，新请求返回 `QUEUE_LIMIT`。页签导航取消过时请求并抑制迟到结果。

静态缩略图展示源文件实际字节哈希和 Session 身份。PNG 和 JPEG 的这些信息位于证据详情。仅当持久化的成功 Tool 调用/结果配对匹配 Session、调用、工具、绝对路径和当前哈希时，才展示调用身份及已记录 QC。记录缺失、过大、失败或不匹配均保持未核实。QC 仅展示原记录，不由预览重新计算或背书。

数据集视图以流式方式读取私有快照，GeoJSON 上限为 32 MiB，GeoPackage、FlatGeobuf 和 GeoTIFF 上限为 256 MiB。最多列出 64 层，并显示当前层的坐标系与可得要素总数。地图在下一次请求加载期间保留最近完成的采样及其范围。属性独立于地图范围，按整层源顺序每页读取 25 条，最多显示 24 个字段，末页偏移上限为 20,000。GeoTIFF 支持切换波段，按所选波段显示最近邻灰度采样范围。切换图层、范围、页码或波段时取消前一次请求。

存在地理变换时，GeoTIFF 元数据包含由四个角点变换得到的源坐标范围。

宿主计算工程摘要后再次核对 QGIS 版本、图层摘要和要素标识。任一检查发现变化时，点击回传拒绝签发附件。请重新渲染当前工程并拾取要素。

<a id="dev-note"></a>
## 开发备注

使用 `node_modules/.bin/tsx scripts/generate-typert.ts` 生成描述符，以 `tsc -b` 编译包的两个编译面项目，并运行包 `tsdown` 配置。定向 Python 测试生成真实 Pillow/GDAL 数据并调用 TypeScript 检查；使用部署 Python 执行 `-m pytest packages/gis/data-preview/tests/test_preview.py`。原生提供者检查覆盖进程完成、取消、限时和输出丢失。浏览器验证基于已构建 Host/Web 产物及既有 `apps/web/tests/scaffold.ts`。

预览来源认证要求生产者取得预览授权、会话调用与结果唯一且顺序正确、文件 SHA-256 匹配。相对路径以原会话目录为准。

<a id="model-experience"></a>
## 模型体验

### Read-only preview

#### What the model sees

无。预览不注册 `Tool`、提示词或 Session 事件，不将缩略图发送给模型。

#### Token effect

无。预览不修改模型请求。

#### KV Cache effect

无。预览不修改模型请求前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 缩略图用于探索性查看，不构成科学验证。几何按原坐标系绘制，不进行重投影或宣称对齐。栅格对首波段实数作最近邻采样，排除非有限值、NoData 与 GDAL 掩码无效值。采样有限有效值范围映射为灰度，无效像素透明，常量有效值显示中灰。DTO 和界面报告波段数、CRS、分辨率、NoData、掩码类型、采样范围及 EXPLORATORY_ONLY 状态。该范围不是全数据集统计，缩略图不是真彩色或已认证分类图。不支持或过大的数据会被拒绝。来源匹配识别归档中的矢量缓冲、重投影、裁剪和空间相交计数结果格式；其他格式保持未核实。

- 描述符检查依赖 Linux `/proc`，Windows 尚未验证。解码隔离、私有快照和限时可限制暴露，但不是针对恶意原生解码漏洞的操作系统沙箱。超过 4 MiB 或 10000 事件的 Session 日志不提供来源身份。交互地图使用源坐标并支持读取当前视域。底图、导出、编辑和分析不在插件范围内。
