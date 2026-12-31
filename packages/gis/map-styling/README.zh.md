---
description: "发布原生 QML、多图层 SLD 和可复用的分区 JSON 样式。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-map-styling

[English](README.md) | 中文

## 概述

为矢量和栅格数据导出 QGIS 原生 QML 和多图层 SLD。SVG 标记可以使用内置符号或不可变资产包。包内插件也可以为固定分区版式和多语言专题栅格写入 JSON 图例。

## 目录

- [使用本包](#use-this-package)
- [QML 和 SLD](#qml-and-sld)
- [发布](#publication)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

启用 `gis-map-styling`，为 `trustedRoots` 配置规范的绝对路径，并在其中使用可写工作区。提供严格递增的有限 `upperBounds`、比阈值多一项的 `classes`、`noData` 和尚未使用的 `output`。每项须包含首尾无空白的互异 `label` 和互异的 `#RRGGBB` 格式 `color`。文件以小写保存颜色。

省略 `schemaVersion` 或设为 1 时，使用二至四级分类、非白颜色和最多 24 个可打印 ASCII 字符的标签。等于阈值的值归入较低一级。输出须为工作区根目录中的 ASCII .json 文件名。

设置 `schemaVersion: 2` 时，支持二至八级分类，标签最多 64 个可打印 Unicode 字符，可包含中文、单位、面积和百分比。允许白色和中性色。阈值是下一级的起点，例如 `upperBounds: [-0.25, -0.1, 0, 0.1, 0.25]` 将 0.25 归入第六级。已有分类栅格可按图例顺序指定 1 至 65535 之间的互异 `classCodes`，省略时从 1 起连续编号。Unicode .json 路径可使用工作区内的已有子目录。

<a id="qml-and-sld"></a>
## QML 和 SLD

在包内插件条目的 `cartography` 下配置绝对路径 `qgisPrefix`、已安装的 `qgisVersion`，以及 `timeoutMs`、`memoryBytes` 和 `maxOutputBytes` 上限。沙箱默认使用系统 Python，也可以显式指定。要解析已安装的 SVG 符号，请将 `cartography.registryRoot` 指向资产注册表使用的私有目录。

调用 `map.styling.export` 时提供按顺序排列的图层 ID 和渲染器规格，并指定新的 `runs/name`。在 Linux 上，宿主会按需创建 `runs/`。矢量样式支持单一符号、分类、分级和字段字面值规则。栅格样式支持伪彩色、山体阴影和 RGB 波段组合。

分级样式的每个分级需要一个色样。使用 `method: manual` 时，在 `breaks` 中提供 `k + 1` 个严格递增的数值，可省略 `values`。等距、分位数、Fisher–Jenks 和标准差方法都需要在 `values` 中提供字段观测值。区间包含下界，只有最后一级包含上界。

设置 `noDataLabel` 或 `noDataColor` 可将空值属性显示为独立图例项。另一项使用默认设置，标签为 `No data`，颜色为 `#d9d9d9`。此图例项在 QML 中使用 `IS NULL`，在 SLD 中使用 `PropertyIsNull`。数值分级排除空值。

SVG 点标记可以选择内置符号或 `pack-id:symbol`。导出工具将文件和哈希绑定到同一个 `assetSnapshotDigest`，并使用调用方或工作流指定的摘要。QML 内嵌核验过的 SVG 字节。SLD 引用同目录导出的 SVG 文件。v2 结果包含每个 QML 的路径和摘要，供版式工具使用。

使用 `map.styling.inspect` 检查渲染器结构，并读取本地 SLD 的具名图层或 QML 的渲染器类型。QML 和 SLD 解析拒绝 DTD、实体声明、处理指令、脚本和外部链接。沙箱读回核验后发布样式目录，已有目标目录保持原样。工作进程检查或导出失败时，宿主会报告固定的错误代码、阶段和原因。

<a id="publication"></a>
## 发布

工具将完整的私有文件链接至目标位置，再核验发布的字节。已有文件保持原样。操作中断后，先检查输出，再选择新文件名。

制图适配器可使用 `cartographyRequiresInspection(error)` 判断发布或清理失败后是否需要操作人员先检查，再启动下一项任务。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 样式创建

#### 模型看到什么

`map.create_style` 返回输出路径、SHA-256 摘要、字节数和读回状态。图例保存在文件中。QML 和 SLD 工具返回核验过的图层数、路径和哈希，并在有记录时返回资产快照摘要。

#### Token 影响

输入长度随标签数量和文字长度增加。回执省略分类列表。

#### KV 缓存影响

工具使用常规会话历史，不改变缓存设置。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 调用方选择阈值并提供标注。工具无法核验源统计数据或渲染主机的字体覆盖范围。固定版式使用方需要 v1。
- 各 SLD 客户端对栅格色带模式和山体阴影角度扩展参数的支持不同。QML 保留 PyQGIS 渲染器设置。
