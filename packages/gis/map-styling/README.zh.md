---
description: "为固定分区图和多语言专题栅格生成可复用的 JSON 样式。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-map-styling

[English](README.md) | 中文

## 概述

启用包内插件后，可在 Linux 会话工作区写入可复用的 JSON 图例。样式记录明确的阈值、有序的分类和独立的 NoData 项。固定分区版式使用 v1，多语言地图和整数分类编码使用 v2。

## 目录

- [使用本包](#use-this-package)
- [发布](#publication)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

启用 `gis-map-styling`，为 `trustedRoots` 配置规范的绝对路径，并在其中使用可写工作区。提供严格递增的有限 `upperBounds`、比阈值多一项的 `classes`、`noData` 和尚未使用的 `output`。每项须包含首尾无空白的互异 `label` 和互异的 `#RRGGBB` 格式 `color`。文件以小写保存颜色。

省略 `schemaVersion` 或设为 1 时，使用二至四级分类、非白颜色和最多 24 个可打印 ASCII 字符的标签。等于阈值的值归入较低一级。输出须为工作区根目录中的 ASCII .json 文件名。

设置 `schemaVersion: 2` 时，支持二至八级分类，标签最多 64 个可打印 Unicode 字符，可包含中文、单位、面积和百分比。允许白色和中性色。阈值是下一级的起点，例如 `upperBounds: [-0.25, -0.1, 0, 0.1, 0.25]` 将 0.25 归入第六级。已有分类栅格可按图例顺序指定 1 至 65535 之间的互异 `classCodes`，省略时从 1 起连续编号。Unicode .json 路径可使用工作区内的已有子目录。

<a id="publication"></a>
## 发布

工具将完整的私有文件链接至目标位置，再核验发布的字节。已有文件保持原样。操作中断后，先检查输出，再选择新文件名。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 样式创建

#### 模型看到什么

`map.create_style` 返回输出路径、SHA-256 摘要、字节数和读回状态。图例保存在文件中。

#### Token 影响

输入长度随标签数量和文字长度增加。回执省略分类列表。

#### KV 缓存影响

工具使用常规会话历史，不改变缓存设置。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 调用方选择阈值并提供标注。工具无法核验源统计数据或渲染主机的字体覆盖范围。固定版式使用方需要 v1。
