---
description: "GIS 设计名录和原生宿主库存的只读视图。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-plugin-catalog

[English](README.md) | 中文

## 概述

GIS 设计名录和原生宿主库存的只读视图。

## 目录

- [用法](#usage)
- [查询](#query)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

`nativeFacts` 将支持的原生测量值、渲染结果与工作台调用身份绑定。`matchesReceiptV2` 核验绑定关系和卡片文本。卡片本身不授予预览或交付权限。 GeoAI 卡片只核验清单所记的文件计数、回读摘要与调用身份，脚本输出的指标不构成科学结论。制图卡片依据已发布的符号、分级、样式、布局、标注和图集元数据重算测量值。合规卡片统计技术检查结果，并保留法律审查状态。

原生分析卡片报告 IDW 覆盖率、邻接数、全局 Moran’s I 及其置换 p 值、回归指标、时间支持度、轨迹段和路网摘要。工作台将卡片与单次调用绑定，保留原始科学验证状态。

遥感卡片按处理方法和调用身份核验原生结果。雷达与热红外卡片分别要求物理量为 gamma-zero 后向散射和地表温度。Landsat 元数据卡片核对输入和收据摘要，宽高来自元数据声明。分类一致性卡片在没有配对像元时仅报告计数。检测卡片报告固定尺度红波段模板匹配框数，不能据此推断类别或置信度。

专题卡片核对结果模式、原生状态（若有）和科学适用范围。含调用标识的处理结果必须与调度记录一致。CEMS 要素总数包含无效多边形，另列无效数量。NDVI 掩膜仅提供探索性植被代理计数。

GRASS、SAGA、Whitebox 和 OTB 卡片报告滤波前后的有效像元数。GeoPackage 与 PostGIS 卡片报告应用条数上限后的返回行数，PostGIS 另列核对过的授权数据点数。每张卡片均要求调用标识一致、原生质检通过并具备产物摘要。科学适用性仍未验证。

摄影测量卡片报告元数据读取、位姿注册计数、影像对匹配与地理配准拼接覆盖量。MVS 准备、COLMAP CPU 匹配和 ODM 数据集检查各自只覆盖对应阶段。计数不能证明已完成稠密重建或达到测量精度。

工作台从原生结果提取三维距离、网格计数、场景图层、瓦片包围盒超界量、指定时刻状态、LAS 高程、GEOID18 高程、观测计数、水准残差、测设距离与 GPS 解算历元数。高程保留正负号。原生水准平差卡片与复合闭合差收据分开核验。

工具收据版本表示该工具获准的最高版本，包级版本取所属工具的最大值。生成器按工具名、插件、版本及产物类型核验 `native-v2` 声明。该配置不授予预览或交付权限。`composite` 声明对应额外的单文件执行方式。调用需要可写会话及沙箱策略，第二次只读运行核验通过后才排他发布。`gis.receipt.v2` 卡片绑定输入与产物摘要、调用身份和读回测量值。

GIS 插件目录是可选的宿主服务。它读取与包一同发布的 canonical 设计，并分别显示包解析、Loader 状态和工具可见性。受信宿主需要查询时，可通过 DSH profile 启用默认禁用的 `gis-plugin-catalog` 条目。

目录生成器按静态工具归属审计包的工作流声明，并生成显式的非训练预算。`./contracts` 入口按回读字段和调用标识核验原生 v2 事实卡。部分原生格式需要独立回读字节才能完整核验。类型化 ZIP 回执还校验成员来源、CRS 和清单摘要。目录核验回执一致性，调用方在复用前仍须重新检查文件访问授权及实际字节。

宿主调用方将已授权的工作流回执束和调度器的 `verifyStepReceipt` 传给 `./contracts` 导出的 `extractDagStepFacts`。读取器要求运行已完成，按执行顺序校验每条回执及其父链，保留原始步骤载荷，并将派生测量值绑定到回执摘要。宿主按审批图确认步骤归属。文件使用方另行核对当前字节。

<a id="query"></a>
## 查询

`ctx.gisPluginCatalog.listCatalog(query, view)` 支持文本、主分类、目录分类、设计状态和 Loader 状态筛选，按 canonical ID 排序，每页最多 100 项。下一页沿用相同查询条件和服务返回的游标。结果快照、筛选条件或服务实例变化时，需重新读取第一页。`getCatalogEntry(id, view)` 按 canonical ID 查询。原生调用方可在 `view` 中传入实际作用域、当前步骤的工具准入和取消信号。

包解析、Loader 激活和作用域内的工具可见性各自记录。宿主库存不可用时仍可查询包内设计，Loader 状态显示未知。工具归属取自包内静态声明，遇到作用域内同名覆盖时显示归属未知。每次查询重新读取宿主状态，输出保留限定的字段。

<a id="dev-note"></a>
## 开发备注

执行 `python3 -B packages/gis/plugin-catalog/scripts/generate-catalog.py`，再追加 `--check` 复核。生成器核对 `dshGis` 声明与静态工具归属，生成目录及 `capabilities.generated.ts`。收据版本 0 不授予生产者权限。预览、交付、只读调用和批量读取均需显式授权。`./contracts` 入口无需激活目录服务。

已启用的 `gis-workflow-dag` 插槽拥有九个 `gis.workflow.*` 操作。状态收据将操作受理或拒绝结果及报告的修订绑定到经审计的调度器回读。工作流资产变更回执将 `beforeSnapshotDigest` 和 `afterSnapshotDigest` 纳入读回哈希。

生成器还会将[经审阅的工作流契约](scripts/workflow_contracts.py)与所属插件的完整静态工具清单比对，生成 [GIS 智能体规划](../agent-planning/README.zh.md#compile-a-workflow)使用的查询表。对于快照调度工具，生成器从 Cordis 工具定义读取名称，并核对经审阅的所属插件和基础工作流端口。各扩展的具体语义由签名扩展描述符提供。审查工具名称、端口、副作用和授权范围的变更时，一并核对受影响的契约版本。

GeoAI 规划工具显式获得只读调用权限，结果仅包含规划数据。GeoAI 清单收据由 CPU 脚本工具生成，每次调用均须独立授权。共享包中的工作流声明覆盖相应规范归属项的所有工具。

<a id="model-experience"></a>
## 模型体验

### Host catalog

#### What the model sees

无。服务向原生宿主调用方提供只读目录视图。

#### Token effect

无。

#### KV Cache effect

无。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 生成器使用仓内固定的[目录基线](catalog-baseline.json)，并从 [V8 扩展登记表](v8-extensions.json)读取各阶段登记。激活保留项时填写设计名称、类别、子类和设计状态，再在所属包清单登记能力。包根入口使用 `dshGis`。共享包使用以规范 ID 为键的 `dshGisExtensions`，并用 `entrypoint` 指定构建产物的导出项。可选的 `skills` 列出已有的内置技能目录，技能准入由配置档控制。名录摘要覆盖固定基线，包与工具摘要覆盖已审计清单。
