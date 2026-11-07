---
description: "配置并验证受管 QGIS Processing 的有界多边形交集、联合、差异与擦除，以及独立 OGR 读回检查。"
kind: package-reference
---
# @deepseek-ai/dsh-gis-vector-overlay

[English](README.md) | 中文

## Summary

将多边形交集、联合片段或 A 减 B 的剩余部分写入新 GeoPackage。保留来源属性、空值和要素沿袭，并在成功结果中返回哈希与独立几何检查。适用于显式相同 CRS 数据集的有界平面叠加。不修复或重投影输入，也不认证科学或业务有效性。

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

在已提供原生 Tools、原生工具执行器与本地子进程 Provider 的 Host 组合中挂载此具名导出插件。显式配置获准 Python/QGIS 运行时、工作区授权、版本、预算和比较容差。不进行后端发现、Provider 安装、包下载或降级。[cordis.patch.yml](cordis.patch.yml) 中禁用的条目是部署模板；本包不声明或自动激活 profile bundle。

### Configuration

所有配置字段必填。此 Linux 测试配置使用受管系统运行时；路径与获准版本仍由部署方明确选择。

```json
{"python":"/usr/bin/python3","qgisPrefix":"/usr","workspaceRoot":"/approved/session/root","qgisVersion":"3.44.12-Solothurn","gdalVersion":"3.11.5","geosVersion":"3.14.1","maxFileBytes":16777216,"maxOutputBytes":16777216,"maxFeatures":1000,"maxFields":64,"maxComparisons":100000,"timeoutMs":30000,"qcAbsoluteAreaTolerance":0,"qcRelativeAreaTolerance":0}
```

`python`、`qgisPrefix` 与 `workspaceRoot` 为绝对路径。后端版本不匹配时报 `NOT_READY`。文件与输出预算为正整数，上限 64 MiB；要素、字段、成对比较上限分别为 100000、128、1000000。超时为 1–300000 ms，覆盖快照、两个 worker、QC 与发布。字节预算在有界快照和发布前检查，不是 QGIS/OGR 计算期间的文件系统配额。QC 前限制要素数和成对工作量；Processing 在检查输出要素数前会将结果物化到内存。

两个面积容差必须显式设置，有限且在零到 1e-6 之间。OGR 对称差面积不得超过绝对容差加相对容差乘预期面积；EPSG:32654 单位为平方米，EPSG:4326 为平方度。这些配置比较引擎结果，不代表实测位置精度。

### Tools and data policy

每个 Tool 仅接受五个字符串 `{input, layer, overlay, overlayLayer, output}`。A 为 `input`；B 为 `overlay`。文件必须为原生 Session 工作区及部署授权根内的 Session 相对 `.gpkg` 路径。父目录必须已存在，并使用精确图层名。拒绝绝对路径、穿越、符号链接、活动 SQLite sidecar、未知参数与覆盖。输出含一个 `overlay` MultiPolygon 图层。

| Tool | 多边形结果 | 属性 |
| --- | --- | --- |
| `vector.overlay.intersection` | 每个来源对的 A∩B | A 字段；B 字段加 `overlay_` 前缀 |
| `vector.overlay.union` | 成对交集及仅属于单侧的剩余部分 | 双方属性；缺失侧为空值 |
| `vector.overlay.difference` | A\B | 仅 A 字段 |
| `vector.overlay.erase` | A\B | 仅 A 字段 |

联合保留来源组，绝不跨来源身份融合。同一来源组的多个部分可保留为一条记录。A 或 B 内部重叠要素保留逐要素的重数；这不是全局无重叠覆盖划分。`source_a_fid` / `source_b_fid` 为 FID 字符串；`source_a_row` / `source_b_row` 为与输入哈希绑定的从 1 开始的迭代行号。差异和擦除仅含 A 沿袭。FID 不跨文件修订永久稳定。

A 字段保留名称；B 字段使用 `overlay_` 前缀。前缀、大小写不敏感名称、FID/几何或保留沿袭名称冲突均失败，不静默改名。支持标量字符串、整数、int64 与实数。空值和精确 int64 保留在 GeoPackage 中，不转为 JSON 属性全集。双方必须声明等价的 EPSG:32654 或 EPSG:4326，使用传统 XY 坐标。要求有效、非空、线性的 XY Polygon/MultiPolygon 要素；支持空图层和合法空结果。仅边界接触不产生多边形。拒绝 Z/M、曲线、无效或空几何，不进行修复。EPSG:4326 按平面经纬度拓扑处理，不声明地面面积、长度或精度。

### Controlled runtime installation

此 III-A 发行明确采用模式 B 的受控系统运行时例外：tarball 包含适配器和 Python worker；匹配的签名 OS 包提供 QGIS native Processing、Python bindings、OGR/GPKG、GEOS 和 PROJ。运维方在受管镜像中部署获准运行时；插件绝不安装或升级它。实测 Fedora 43 x86_64 安装含 QGIS/python3-qgis 3.44.12-1.fc43、GDAL/python3-gdal 3.11.5-1.fc43、GEOS 3.14.1-1.fc43、PROJ 9.6.2-2.fc43 和 Python 3.14.5-1.fc43。这不是自包含 QGIS 发行。

已安装 RPM 元数据声明 QGIS 为 GPL-2.0-or-later 与组件许可证集合，GDAL 为 MIT，GEOS 为 LGPL-2.1-only，PROJ 为 MIT，Python 为 Python-2.0.1。再分发镜像时须保留发行通知并满足源码/重新链接义务。完整传递许可证与 ABI 闭包为 UNVERIFIED；元数据事实不构成法律批准。

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>原生执行、发布与恢复</summary>

通过 `ctx.tools.execute({calls:[{type:'tool-call',id,name,arguments:JSON.stringify(args)}],agent,signal})` 调用。agent 提供原生 Session cwd 与身份。读取 `.value` 前先检查 `results[0].result.isError`；成功结果渲染为 JSON 文本。稳定的 `[CODE]` 异常由现有原生流水线渲染。本插件仅拥有四个 `vector.overlay.*` 注册；现有 `vector.clip` 所有权和行为不变。

每个实例仅运行一个操作；并发调用报 `BUSY`。Cordis effects 拥有注册和引擎销毁。fiber 销毁移除 Tools、中止工作并等待受管子进程退出和清理。现有子进程 Provider 仍由 Host 拥有。私有 Qt/XDG/QGIS 路径和禁用 PROJ 联网避免全局 profile/cache 写入。未知运行时文件、被替换的 inode 或移动的目录均保留，绝不递归清扫。

固定 QGIS native 算法读取已固定身份的只读来源快照。OGR 使用自身 Intersection/Difference/Union 结果，独立检查每个输出几何、CRS、属性、空值和来源组。第二个进程检查精确交付副本；发布前后再次核对原输入哈希。向固定身份目标目录创建硬链接，原子拒绝已存在路径。收据保留 task/run/Session/call 身份、参数、运行时/worker 版本、来源/输出哈希、策略和 QC。参见 [engine.ts](src/engine.ts) 与 [backend.py](src/backend.py)。

普通失败不发布输出。所有权不确定时 `CLEANUP_OWNERSHIP` 保留 staging；恢复前检查私有路径。原生计算期间突然终止可能保留部分运行时文件，不虚报清理完成。`PUBLICATION_UNKNOWN` 保留目标和预期哈希供人工检查；绝不自动重试、覆盖或删除。这些本地文件系统防护不是抵御恶意同 UID 写入者的沙箱。

</details>

### Verification

在任务环境运行 `/home/master/.local/share/uv/tools/pytest/bin/python -B -m pytest -p no:cacheprovider -q packages/gis/vector-overlay/tests`。pytest 解释器调用 `/usr/bin/python3` 运行 QGIS/OGR。`tests/test-isolated.py --host <built-DSH-root> --output <task-output>` 执行严格包编译、真实包内 tsdown 构建、构建后类型检查、npm 打包、解包及基于只读 Host peer 的原生/Loader 执行。构建与测试实例留在任务内，不改共享产物和锁文件。

手工编写的 [SDK 场景](../../../snapshots/sdk/gis-vector-overlay/snapshot.yml) 通过场景专用 patch 启动真实 `dsh --profile sdk-minimal` 进程，无 API 凭据重放持久 Session。它检查四个 Tool 注册、依次执行 intersection 与 union、比较完整工作区，并用独立 OGR 检查精确几何、schema、int64/null 属性与来源关联。比较前验证原始输出哈希与 SQLite 完整性；仅在比较副本中稳定 GeoPackage 时间戳与配对 SQLite 事务计数器。真实 Session/输出文件不变。

运行 `/home/master/.local/share/uv/tools/pytest/bin/python -B packages/gis/vector-overlay/tests/test-session-replay.py --host <built-DSH-root> --output <new-task-output-directory>`，利用任务私有依赖链接构建/打包适配层、重放 Session 并检查语料所有权与规范化固定点。此测试仅适用于 Linux，要求上述精确受管运行时与既有 Host 构建依赖；不下载依赖。runner 删除临时依赖投影，保留日志、哈希、tarball 与包内生成的 `lib/` 供检查。

-----

<a id="further-exploration"></a>
## Further Exploration

执行所有权与可复现示例参见 [原生 Tools](../../../docs/subsystems/tools.zh.md)、[架构](../../../docs/architecture.zh.md) 和 [包测试](tests/native.test.mjs)。

-----

<a id="model-experience"></a>
## Model Experience

### Polygon overlay Tools

#### What the model sees

模型看到四个 `vector.overlay.*` Tool、五个字符串参数及紧凑 JSON 收据。完整几何和属性表保留在 GeoPackage 中；不添加提示词章节或模型请求。

#### Token effect

Tool schema 上下文由 [schema.ts](src/schema.ts) 与四个描述固定。结果受 stdout/收据上限约束，包含数据集路径和哈希，不包含完整要素。

#### KV Cache effect

Tool schema 在调用间保持稳定。参数、路径、哈希与执行身份在工具结果中变化，可能改变缓存对话后缀；插件不新增独立缓存。

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- 要求 Linux 文件描述符与硬链接语义；Windows 和 macOS 为 UNVERIFIED。获准 QGIS 系统运行时是明确部署前提。
- D0 精确夹具验证有界工程行为。真实 D2/D3 数据、科学/业务有效性、完整依赖/许可证闭包、PluginManager 安装/移除及 HMR 仍为 UNVERIFIED。
- 不提供修复、重投影、任意 Processing、其他 CRS、Z/M/曲线、点/线、日期/二进制/列表字段、测量或拓扑规则验证。跨日期变更线和球面拓扑不在此平面 API 范围。
- 成对 QC 与内存 Processing 限制实际数据规模。资源配置不构成内核内存/CPU/磁盘配额。全仓集成检查与包测试分开执行。

<a id="dev-note"></a>
### Dev Note

<details>
<summary>维护者验证范围</summary>

D0 夹具是专门编写的精确多边形与属性，以 CC0 供测试使用。隔离报告记录命令、运行时/peer 版本、源码哈希、tarball 身份与实例清理。它验证打包产物的原生执行和真实 cordis.yml 加载，不代表正式集成或宿主 Acceptance。Main 负责这些独立决定。

</details>
