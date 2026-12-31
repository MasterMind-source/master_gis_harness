---
description: "在 GIS Harness Host 部署中验证有界 GeoPackage 结构，并将显式、可审计的属性映射写入新成果。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-schema-clean

[English](README.md) | 中文

## 概述

用 `dataset.schema_validate` 检查 GeoJSON 或 GeoPackage 矢量字段、声明的 CRS、坐标单位、二维几何及显式字段和值规则，源文件保持原样。用 `dataset.attributes.clean` 按显式映射和有序操作清洗属性。重新打开新 GeoPackage 并逐条回读核验后才发布。配置档安装以及拓扑、位置和业务含义认证均超出本包范围。

## 目录

- [使用本包](#use-this-package)
- [实现说明](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [交互说明](#interaction-details)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

两个工具均要求空间 GeoJSON 或 GeoPackage 自带坐标参考系。`schema.crs` 只校验已有坐标参考系。校验时可用 `table` 指定 UTF-8 CSV，检查表头、行数及各列空白计数。传入 CSV 时，两种收据均包含其路径和摘要。

对于单图层 GeoJSON，省略 `layer` 或填写不含扩展名的文件名，即可解析其内部图层名。回执会报告解析得到的名称。GeoPackage 须填写确切的图层名。`keepFields` 按给定顺序和确切名称选取空间字段，再检查 `maxFields`（整合包配置为 64，上限为 128）。请包含所有引用的空间字段，包括关联键。扫描的源字段最多 512 个。使用 `onInvalid: "quarantine"` 时，完整源字段结构也须符合 `maxFields`。

关联 CSV 时，将 `onInvalid` 设为 `"fail"`，在 `join` 中指定 CSV 路径 `input`、空间图层键 `leftKey`、CSV 键 `rightKey` 和规范化方式 `normalize`（`exact` 或 `trim_upper`）。两侧键均为字符串。`columnAliases` 可在校验 63 字符表头上限前，将最多 128 个确切的 CSV 表头映射成简单名称，每个原表头长 1–512 个 UTF-8 字节。映射后的名称忽略大小写后须唯一。CSV 校验报告、`rightKey`、`repair.field` 和 `fieldMap` 中的 `csv.Column` 均使用映射后的名称。经数据所有者确认后，可用 `repair` 在另一列 `field` 精确匹配 `equals` 且只匹配一行时，将该行的空白键补为 `key`。

默认 `joinMode: "strict"` 要求规范化后两侧键完整地一一匹配。设置 `joinMode: "left"` 可保留每个空间要素。空间键为空或未匹配时，包括重复出现且在 CSV 中无匹配的 `-99` 等标记，来自 CSV 的目标字段写为 SQL NULL。这些目标字段须允许空值。重复的空间键可使用同一匹配的 CSV 行。左连接将空白键行和未使用的 CSV 行计为额外行，并拒绝规范化后重复的非空 CSV 键。对于已匹配的 CSV 值，可用 `map_null` 和显式 `nullTokens`（如 `["", "NA"]`）在类型转换前置空。

关联回执在 `matchRate` 中记录 `totalFeatures`、`matchedFeatures`、`validObservations`、`unmatchedFeatures`、`matchedNullFeatures`、`noDataFeatures` 和 `extraTableRows`。对于已匹配要素，除关联键外的所有已映射 CSV 值在转换后均非空，才计为有效观测。`noDataFeatures` 汇总未匹配要素和已匹配但至少有一个观测值为空的要素。`qc.matchRateMatches` 确认计数与独立回读一致。

请在已提供 `tools` 和 Host `LocalSubprocessRuntime` 的 Host 组合中，以 function Plugin 方式挂载 `gis-schema-clean`。明确配置绝对 Python 可执行文件、GIS 授权根目录，以及正数的文件、输出、要素、字段和运行时限额。指定的解释器必须能导入 GDAL/OGR 3.11.5；本插件不会发现、下载、安装依赖，也不会切换后端。调用方必须提供真实 Session，并使用其工作区根目录。

`dataset.schema_validate` 从相对于会话工作区的 `.geojson` 或 `.gpkg` 文件读取一个图层，报告字段、声明的 CRS、坐标单位、几何类型、空值性、几何问题和有序值规则计数。校验和清洗接受仅含二维 Polygon 和 MultiPolygon 的面图层，报告几何类型为 MultiPolygon。清洗时将 Polygon 写为仅含一个面的 MultiPolygon。可选字段类型仅包括 string、integer、real、boolean 和 date。值规则支持 `not_null`、有限数值 `range` 和类型匹配的 `allowed_values`；拒绝 pattern 规则、SQL 和规则表达式。源 CRS 缺失时报告错误，不推断 CRS。验证返回 `passed` 或 `failed`，失败检查不会修改源文件。

`dataset.attributes.clean` 要求非空的显式源字段到目标字段映射、每个目标字段的类型和空值性、有序的 `trim`、`change_case`、`replace_value` 或 `map_null` 操作，以及显式 `onInvalid` 策略。无法无损表示的类型转换会被拒绝。使用 `fail` 时，任何要素无效都不会发布成果。使用 `quarantine` 时，插件会将无效要素的完整原始属性和几何复制至 `quarantine` 图层，并返回计数和有界问题报告。主输出保留坐标和图层 CRS。质检比对提升为多面后的几何。字段与规则计数涵盖所有源记录中已尝试的操作，包括随后被隔离的记录；独立 QC 回放不增加计数。每项记录尝试、通过、失败、变化和置空数，并以未尝试数记录行失败后跳过的工作。规则 `applied` 等同于尝试数，字段 `converted` 等同于变化数；报告 `converted` 表示被接受的行数，报告 `nullified` 表示成功规则操作导致的置空次数。

两个工具都会拒绝绝对路径、URI 语法、路径穿越、符号链接、含糊图层名、已存在输出文件、正在写入的 GeoPackage、不支持的驱动、缺失 CRS、不支持的几何、超限参数/字段/要素/文件字节数或运行时间。`maxFileBytes` 限制源快照；`maxOutputBytes` 独立限制清洗成果、交付及发布核验，可大于输入限额。调用前应关闭其他 GeoPackage 写入进程。发布结果不确定时不要重试；先核对报告中的输出路径和哈希。

Host 部署使用显式 patch 项，而不是包安装命令：

```yaml
- id: gis-schema-clean
  name: gis-schema-clean
  config:
    python: /absolute/path/to/python3
    workspaceRoot: /authorized/session/root
    maxFileBytes: 16777216
    maxOutputBytes: 16777216
    maxFeatures: 100000
    maxFields: 128
    timeoutMs: 30000
```

部署方提供 Python 解释器、GDAL/OGR 3.11.5 及其所需的原生库，包括 PROJ。请核对目标系统的原生库兼容性及依赖许可证。两个工具均使用 OGR 执行操作。

加载示例 `cordis.patch.yml` 前，请设置 `SCHEMA_CLEAN_BACKEND_PYTHON` 或 `GIS_BACKEND_PYTHON`，并设置 `SCHEMA_CLEAN_WORKSPACE_ROOT`。

-----


<a id="understand-the-implementation"></a>
## 实现说明

<details>
<summary>Host 执行与审计记录</summary>

本包只注册 `dataset.schema_validate` 和 `dataset.attributes.clean`。Host 将私有 Session 快照交给隔离运行的 Python OGR helper。输出先在独占私有目录内创建、关闭、重开并逐要素核验，再通过同文件系统的独占发布完成交付。Host 比较输入哈希，核验输出身份与哈希，并将发布状态不确定的结果保留给操作人员检查。两种收据均保留完整显式参数（包括验证 schema）、插件/工具/schema 版本、`callId`、Session 身份、源路径与哈希、运行时身份、执行时间戳及任务/运行标识。清洗还记录输出路径与哈希、映射、规则顺序、计数及回读结果。取消和卸载会终止并等待受管子进程退出，然后才清理临时文件。详见 [engine.ts](src/engine.ts)、[backend.py](src/backend.py) 和 [schema.ts](src/schema.ts)。

</details>

-----


<a id="further-exploration"></a>
## 延伸阅读

参见 [GDAL/OGR 矢量 API](https://gdal.org/en/stable/api/vector_layers.html)、[GIS 包组说明](../README.zh.md)和[仓库防御规则](../../../docs/defensive-patterns/general.zh.md)。

-----


<a id="interaction-details"></a>
## 交互说明

模型可使用两个已注册工具，并须提供明确字段和验证参数。输出为有界检查结果或清洗收据；不支持的规则、不安全路径和无效映射会失败关闭。工具不对拓扑、位置精度或领域规则真实性作出结论。

<a id="dev-note"></a>
## 开发备注

无。

## 工作流执行

模式工作进程申请一个 CPU 线程。工作流声明要求工作区授权，并区分只读验证和发布新矢量文件的属性清洗。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `dataset.attributes.clean`、`dataset.schema_validate` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 使用部署方控制的本地文件系统，防止恶意并发写入。经过验证的运行环境使用 Linux 路径固定机制。OGR 行为可能随构建而异。输出字节限额在发布前检查，请为临时写入预留磁盘空间。
- 清理时保留无法通过设备号和 inode 确认归属的临时条目。发布前检测到源文件变化时停止交付。发布后检测到变化时返回 `PUBLICATION_UNKNOWN` 并保留输出。请核对报告的 Session 相对路径及预期 SHA-256，再决定是否重试或删除输出。
