---
description: "在 GIS Harness Host 部署中验证有界 GeoPackage 结构，并将显式、可审计的属性映射写入新成果。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-schema-clean

[English](README.md) | 中文

## 概述

检查 GeoPackage 矢量字段、声明的 CRS、坐标单位和二维几何，并核对显式字段和值规则，不修改源文件。属性清洗只能通过显式映射和有序操作列表执行；完整重开及回读核验通过后才发布新 GeoPackage。既有 `dataset.inspect` 仍由 QGIS 实现独占。本包不安装 profile，也不认证拓扑、位置或业务含义。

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

请在已提供 `tools` 和 Host `LocalSubprocessRuntime` 的 Host 组合中，以 function Plugin 方式挂载 `gis-schema-clean`。明确配置绝对 Python 可执行文件、GIS 授权根目录，以及正数的文件、输出、要素、字段和运行时限额。指定的解释器必须能导入 GDAL/OGR 3.11.5；本插件不会发现、下载、安装依赖，也不会切换后端。调用方必须提供真实 Session，并使用其工作区根目录。

`dataset.schema_validate` 读取一个 Session 相对 `.gpkg` 文件和显式图层。报告字段、声明的 CRS、坐标单位、几何类型、空值性、几何问题和有序值规则计数。可选字段类型仅包括 string、integer、real、boolean 和 date。值规则支持 `not_null`、有限数值 `range` 和类型匹配的 `allowed_values`；拒绝 pattern 规则、SQL 和规则表达式。源 CRS 缺失时报告错误，不推断 CRS。验证返回 `passed` 或 `failed`，失败检查不会修改源文件。

`dataset.attributes.clean` 要求非空的显式源字段到目标字段映射、每个目标字段的类型和空值性、有序的 `trim`、`change_case`、`replace_value` 或 `map_null` 操作，以及显式 `onInvalid` 策略。无法无损表示的类型转换会被拒绝。使用 `fail` 时，任何要素无效都不会发布成果。使用 `quarantine` 时，插件会将无效要素的完整原始属性和几何复制至 `quarantine` 图层，并返回计数和有界问题报告。主输出复制源几何和图层 CRS，不转换二者。字段与规则计数涵盖所有源记录中已尝试的操作，包括随后被隔离的记录；独立 QC 回放不增加计数。每项记录尝试、通过、失败、变化和置空数，并以未尝试数记录行失败后跳过的工作。规则 `applied` 等同于尝试数，字段 `converted` 等同于变化数；报告 `converted` 表示被接受的行数，报告 `nullified` 表示成功规则操作导致的置空次数。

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

指定解释器、GDAL 3.11.5 构建、本机库及其许可证由部署方负责。历史验证使用 `/path/to/gis-python/bin/python3`、GDAL 3.11.5 和 PROJ 9.6.2；这只证明在该 Linux 主机上的本地行为，不代表 Fedora 兼容性或完整依赖及许可证审批。插件不依赖 QGIS、第二个数据集检查器或转换后端。

加载示例 `cordis.patch.yml` 前，请设置 `SCHEMA_CLEAN_BACKEND_PYTHON` 或 `GIS_BACKEND_PYTHON`，并设置 `SCHEMA_CLEAN_WORKSPACE_ROOT`。隔离测试默认使用启动测试的解释器，可通过 `SCHEMA_CLEAN_PROJ_DATABASE` 指定写入证据记录的 PROJ 数据库（默认为 `/usr/share/proj/proj.db`）。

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

<details>
<summary>维护者验证证据</summary>

独立构建通过只读 Host 构建产物和任务临时文件打包并测试本包；不会把插件安装到已发布 profile。测试使用 OGR 创建小型本地 GeoPackage。研究证据（A）来自已提供的 GDAL/OGR 选型和有界算法设计；候选构建证据（B）包括本包严格 TypeScript 编译、打包及 tarball 检查；Host 执行证据（C）通过实际已构建的 Cordis peers、ToolsService、native executor 和本地受管子进程执行打包产物。测试使用最小 Host 签发的 Session 上下文，不代表持久 Session 日志或完整 profile 启动。独立报告记录精确命令、peer 修订及版本、运行时身份、源文件哈希、打包产物哈希、原生测试输出和临时实例移除状态。本包编译不能证明仓库整体构建或 hygiene 验收。

</details>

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

- 仅在 Linux 路径固定机制和上述本地 GDAL 3.11.5 运行时完成验证。部署必须使用受控的本地文件系统：inode 核验能检测测试覆盖的替换，但不能充当抵御恶意并发写入进程的操作系统沙箱。输出字节限额在发布前检查，不是 OGR 写入期间的文件系统配额。清理严格核对设备号和 inode；未知或被替换的临时对象保留给操作人员恢复。PATH 错误不暴露绝对文件路径；发布不确定时报告 Session 相对输出路径和预期 SHA-256，并保留成果。发布前检测到源变化则拒绝交付；独占发布后检测到变化则返回 PUBLICATION_UNKNOWN 并保留已发布文件。禁止自动重试或删除不确定成果。其他操作系统、Fedora 软件包、本机 ABI 兼容性、传递许可证和完整 profile 安装仍需独立验证。OGR 驱动语义可能随构建而异。本 helper 不使用 QGIS，也不认证科学或业务正确性。
