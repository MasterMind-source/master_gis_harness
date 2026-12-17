---
description: "在受控的 Linux QGIS、OGR 和 GEOS 环境中配置和验证只读 topology-v1 诊断。"
kind: package-reference
---
# @deepseek-ai/dsh-gis-vector-topology

[English](README.md) | 中文

## 概要

使用 `vector.topology.validate` 只读检查几何有效性、多边形自相交、重叠和缺口。覆盖检查要求明确的同投影单面域，域与源共享输入字节预算。样例截断、输入无效或预算不足时不得宣称无错误。

## 目录

- [使用本包](#use-this-package)
- [支持的 SQLite 结构](#sqlite-supported-profile)
- [复现验证](#reproduce-verification)
- [实现说明](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延后工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>

## 使用本包

参照 [SDK 场景](../../../snapshots/sdk/gis-vector-topology/cordis.yml)配置 Cordis 补丁。部署方提供配置前，组合入口保持禁用。安装、移除和热重载尚未完整验证。

配置 Python 绝对路径、规范工作区根目录及文件、输出、要素、候选对、顶点、问题数与时间的正整数预算。会话目录必须在授权根下。使用会话内的相对路径和显式图层名，拒绝链接、穿越、URI、活动的 SQLite 附属文件和执行期间的来源变化。

从 `geometry_validity`、`self_intersection`、`must_not_overlap`、`must_not_have_gaps` 中选择不重复的规则。使用 `topology-v1` 和预算内的正整数 `maxIssues`。两种覆盖规则都要求提供包含全部源面的单个有效 XY 投影面。面积使用平面单位的平方。自相交按 GEOS 有效性判断。拒绝不支持的坐标系、曲线、Z/M 和非有限坐标。

执行成功仍可能未通过验证。问题截断标记为 incomplete，即使要素扫描完成也清除 scanComplete。以完整统计和规则状态判断结果。FID 仅对应回执标明的输入哈希。

### 部署与许可

已测环境为 Linux、Python 3.14.5、QGIS 3.44.12-Solothurn、GDAL 3.11.5、GEOS 3.14.1、Node 24.18.0 和 DSH 0.2.2-rc.1。缺少环境时返回 BACKEND_UNAVAILABLE。输入、输出和时限不能代替系统资源配额。

npm 包包含 MIT 许可的适配器、固定工作进程及模式模板。部署方提供 QGIS、OGR、GEOS、驱动及 PROJ 资源，需单独核验依赖许可和再分发义务。

<a id="sqlite-supported-profile"></a>

## 支持的 SQLite 结构

在 GDAL 打开前对私有不可变副本关闭扩展加载并设置 `trusted_schema=OFF`。[结构模板](src/gpkg-schema.json)按 GDAL 3.11.5 和 QGIS 3.44.12 的原始建表语句完整匹配。不支持的结构返回 FORMAT。

只允许声明的要素表、标准元数据和已声明的 RTree 对象。要素表须使用简单标识、整数自增 FID、声明的线性几何和普通可空属性。拒绝额外表、自定义索引、视图、生成列、自定义约束和默认值。

RTree 虚表必须匹配声明的几何列、标准扩展及三个影子表。拒绝未声明的 RTree 及用虚表替换的普通要素表。

触发器的名称、所属表和完整语句都须匹配受支持的瓦片矩阵约束、要素计数或 RTree 维护模板。只读检查允许缺少索引。其他版本的模式须单独审查。

<a id="reproduce-verification"></a>

## 复现验证

在协调器分配的工作树和任务环境中运行，使用宿主只读依赖。命令中的宿主路径须与实际部署一致。

```sh
PYTHONPATH=/home/master/.local/share/uv/tools/pytest/lib/python3.13/site-packages PYTHONDONTWRITEBYTECODE=1 /usr/bin/python3 -B -m pytest -q -o cache_dir="$GIS_TASK_OUTPUT/dev06-pytest-cache" packages/gis/vector-topology/tests
PYTHONDONTWRITEBYTECODE=1 /usr/bin/python3 -B packages/gis/vector-topology/test-isolated.py --host /home/master/data/workspace/master_gis/master_gis_harness --output "$GIS_TASK_OUTPUT"
PYTHONDONTWRITEBYTECODE=1 /usr/bin/python3 -B packages/gis/vector-topology/tests/test-session-replay.py --host /home/master/data/workspace/master_gis/master_gis_harness --output "$GIS_TASK_OUTPUT/dev06-gate-session"
```

隔离脚本复制本包，检查类型并将工作进程和模式文件随包构建。在离线环境中安装压缩包并验证原生工具。

会话脚本只使用已打包的插件与只读依赖，按插件名筛选 SDK 回放。

[会话样本](../../../snapshots/sdk/gis-vector-topology/session.v4.jsonl)由 SDK 和无密钥的本地模型片段生成，覆盖成功、缺少覆盖域的拒绝、面积为 3 的重叠和面积为 29 的缺口，以及截断报告。回放核验会话、工具、哈希、规则版本、计数与质检限制。

<a id="understand-the-implementation"></a>

## 实现说明

<details>
<summary>私有快照和受管运行环境</summary>

宿主授权路径并固定输入后复制到私有目录，完成结构预检和有界扫描。退出后核验来源哈希，只清理身份匹配的文件。进程状态不明或文件被替换时保留现场。卸载时等待活动操作结束。

[后端](src/backend.py)执行规则，[引擎](src/engine.ts)管理文件和进程，[原生插件](src/index.ts)提供工具。OGR 对照仍使用同系列 GEOS。

</details>

<a id="model-experience"></a>

## 模型体验

### 只读拓扑诊断

#### 模型看到的内容

提供数据源、图层、规则版本、覆盖域和问题上限后，可见诊断位置、面积、总数、扫描证据、版本和哈希。先核对宿主配置。上限为十万要素、128 MiB 合计输入、128 MiB 报告、一百万顶点、一百万唯一候选对及一千个问题样例。共享边也消耗候选预算，仅正面积相交算作重叠。分批合并后全域检查缺口，稠密候选超限时停止。

#### Token 影响

[工具定义](src/index.ts)提供固定参数说明，`maxIssues` 限制样例，字节预算覆盖整个报告与证据。原始要素保留在工作区。

#### KV Cache 影响

工具说明可共享前缀，路径、哈希、时长、调用标识及问题改变结果后缀。插件不维护独立缓存。

<a id="known-limitations-and-deferred-work"></a>

## 已知限制与延后工作

- 需要 Linux 文件描述符和预装 GIS 环境。跨平台部署、完整许可与插件管理流程、真实大规模数据及科学适用性仍待验证。
- 不执行修复、任意表达式、远程读取或多要素域检查。严格匹配会拒绝自定义结构。部分扫描不能作为通过依据。
