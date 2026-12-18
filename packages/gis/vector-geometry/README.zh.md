---
description: "测量、简化与修复 GeoPackage 要素；说明源文件保护、明确的 CRS/单位规则及独立读回验证。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-vector-geometry

[English](README.md) | 中文

## 概述

测量多边形面积/周长或线长度，简化单要素几何，并将自相交修复结果写入新的 GeoPackage。每份结果包含输入/输出哈希、逐要素证据和独立 OGR 读回 QC。源文件保持不变。

## 目录

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [交互说明](#interaction-details)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

## Use this package

### Configuration and activation

[cordis.patch.yml](cordis.patch.yml) 中的原生 bundle entry 默认禁用，Host 须先提供获准运行时与授权。通过现有 DSH PluginManager 安装打包产物，并以完整配置启用 `gis-vector-geometry`。产物测试验证原生 Cordis 挂载/执行/卸载及仅用于测试的 Loader `cordis.yml` 进程；完整 PluginManager/profile/HMR 安装未经验证。

| 字段 | 必需语义 | 实测示例 / 上限 |
|---|---|---|
| `python` | 可导入 QGIS 与 osgeo 的获准 Python 绝对路径 | 固定 Python 3.14.5、QGIS 3.44.12、GDAL 3.11.5、GEOS 3.14.1 |
| `workspaceRoot` | Host 授权的规范绝对目录 | Session cwd 须位于其内；禁止符号链接路径分量 |
| `maxFileBytes`, `maxOutputBytes` | 独立的正整数源文件/输出预算 | 实测各 16 MiB；各自上限 64 MiB |
| `maxFeatures`, `maxFields` | 每层正整数限制，包含输出新增字段 | 上限 1,000 要素 / 128 字段 |
| `maxVertices`, `maxTotalVertices` | 每要素/每图层的源顶点正整数限制 | 上限 100,000 / 200,000 |
| `maxMemoryBytes` | 子进程虚拟地址空间上限，并非驻留内存 | 最低 1536 MiB；实测/上限 2 GiB；BLAS/OMP 固定单线程 |
| `timeoutMs` | 整次调用的墙钟截止时间 | 实测 30,000；上限 300,000 |

运行时可用不代表工作区已获授权。Tool 调用必须带原生 Session 身份及 cwd。Tool 参数不能选择程序或后端。[runtime-requirements.json](runtime-requirements.json) 说明模式 B 的外置系统运行时例外、ABI/依赖及许可范围。产物包含适配器/后端/types/bundle/许可声明，不包含原生 GIS 二进制或自动运行时安装器。

### Operation semantics

每个 Tool 都要求 `input`、`layer` 和新的 `output` 路径。路径为 Session 相对 `.gpkg` 文件，禁止 URI、路径穿越、符号链接分量、硬链接源文件及活动 SQLite sidecar。父目录必须存在。输出保留精确源图层名、属性、字段定义、FID 和空值状态。FID 必须为 JSON 安全整数范围内的非负整数。源图层必须非空、同型、有限 XY 坐标，且具有明确的非复合 CRS。拒绝集合、曲线、Z/M、空/NULL 几何及混合类型。修复支持 Point/MultiPoint、LineString/MultiLineString、Polygon/MultiPolygon；测量和简化支持线与面。

- `vector.geometry.measure`：明确提供唯一的 `measures: ["area", "length"]` 或支持的子集、`measurementMode: "planar_projected"`、`unit: "metre"` 和布尔 `includePerFeature`。面面积写入 `area_m2`；面的 `length` 是包含洞的全部环周长，写入 `perimeter_m`。线仅支持 `length`，写入 `length_m`。源字段同名即拒绝。始终写入逐要素测量字段；`includePerFeature` 仅控制收据行。汇总值及单位明确标注。无效几何被拒绝。
- `vector.geometry.simplify`：提供有限正数米制 `tolerance`、`unit: "metre"` 和明确布尔 `preserveTopology`。true 调用 `QgsTopologyPreservingSimplifier`；false 调用 `QgsGeometry.simplify`。两者都要求结果有效、非空且保持类型，顶点数不增加，与独立 OGR 简化一致，双向线/边界的保守包含性验证满足容差。true 还核对单要素部件/洞结构。不承诺跨要素拓扑或共享边界保持。
- `vector.geometry.repair`：`method: "make_valid"` 调用 QGIS linework MakeValid，不使用零缓冲。`onTypeChange: "reject"` 要求原几何类型。`"preserve_multi"` 将整个图层规范到对应 Multi 类型，包括已有效要素，仅允许单部件升级为对应 Multi。集合、空结果或维度塌缩使整次调用失败。独立进程的 OGR MakeValid 与相等性校验验证每个结果。收据报告修复前无效数及修复后有效数。

测量/简化要求投影 CRS，线性单位换算在 1e-12 内等于米。拒绝地理/英尺/局部/缺失/复合 CRS；不隐式转换，也不回退到测地线算法。修复通过原生 linework 保留 CRS 和 XY 坐标；地理 CRS 修复报告角度单位，不宣称米制测量。存储轴约定为 XY，不转换。平面网格值不等于地面距离或大地测量认证。

-----

## Understand the implementation

<details>
<summary>保护、发布与恢复</summary>

Host 不跟随链接，以只读方式打开源文件，检查身份/大小/时间及 SHA-256，并创建私有只读字节副本。发布前后均核对源哈希。固定子进程 argv 接收有界 JSON；stdout 限 768 KiB，stderr 限 16 KiB，并施加墙钟/CPU/文件大小/虚拟内存限制。为建立 SQLite 初始结构，子进程文件大小上限至少 1 MiB；交付前另行核对请求的输出预算。新进程以只读 OGR 打开交付副本，逐要素核对 FID、类型化属性/空值、字段定义、CRS、类型、有限坐标和有效性。操作 QC 包含测量的精确几何 WKB 保持、独立原生算法对照，以及简化的完整线段容差包含性。内接容差缓冲是保守判据，可能拒绝临界但有效的结果。

在同一文件系统，将私有交付 inode 独占硬链接到固定的输出父目录，实现原子且不覆盖的发布。此硬链接用于输出提交；源硬链接被禁止。跨文件系统目标在发布前失败。输出父目录变化即拒绝。子进程退出后，清理仅删除有记录的私有 inode；意外/移动/替换的私有对象留给操作者恢复。取消/截止时间及插件卸载会终止子进程，并等待实际退出和清理；每个 Tool 仅允许一个活动调用，同 Tool 并发请求返回 `BUSY`。不同 Tool 可在独立限制下并发。

稳定错误类别包括 `PATH`、`WORKSPACE`、`INPUT_BUSY`、`INPUT_CHANGED`、`OUTPUT_EXISTS`、`PARAMETER`、`SCHEMA`、`GEOMETRY`、`CRS`、`UNIT`、`LIMIT`、`NOT_READY`、`BUSY`、`CANCELLED`、`TIMEOUT`、`QC`、`CLEANUP_OWNERSHIP` 及 `PUBLICATION_UNKNOWN`。发布前拒绝不产生最终文件。若已发布后验证/取消失败，则保留最终文件，错误给出相对路径及哈希；重试前应核查收据。包不会静默覆盖或删除其他写入者的输出。

</details>

-----

## Further Exploration

参见[运行时要求](runtime-requirements.json)、[源执行器](src/engine.ts)、[原生算法与 QC](src/backend.py) 及[数据署名](tests/data/sources.json)。

-----

<a id="interaction-details"></a>
## 交互说明

执行器从其 Node 进程环境读取收据的 task/run 身份，并仅将已定义的 `GIS_TASK_ID` 和 `GIS_TASK_RUN_ID` 身份标记显式转发给后端。缺失的收据身份仍为 `null`。

三个 Tool 使用固定结构化参数及输出 schema。成功渲染为有界 JSON 收据，包含 call/Session/task/run 身份、版本、参数、哈希、QC 和最多 1,000 条逐要素行。`includePerFeature: false` 减少测量响应体积，同时保留输出字段。失败走原生错误结果，不返回成功形状的空值。不修改 system prompt、模型 provider、token 计量或 KV-cache 行为。Tool schema/结果 token 取决于启用 Tool 和返回行数。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>验证与发行证据</summary>

专业测试及隔离打包测试必须使用同一个明确 Python：

```sh
<approved-python> -m pytest packages/gis/vector-geometry/tests -q
<approved-python> packages/gis/vector-geometry/test-isolated.py --host <read-only-built-host> --output <task-output>/isolated
```

隔离脚本执行包级严格 TypeScript/声明编译、ESM bundling、npm 打包及解包，再从产物真实调用原生 Cordis `ctx.tools.register`/`ctx.tools.execute`。测试涵盖解析矩形/洞/3–4–5 线、简化对照和偏差负例、具有实际意义的无效蝴蝶结修复（两个面积 4 的三角形）、全部修复类型、源字节/FID/空值/二进制/Unicode 属性、CRS/单位/维度/类型失败、路径保护、覆盖竞态、busy/取消/截止时间/卸载及 inode 安全清理。公开的 [Natural Earth 卢森堡子集](tests/data/sources.json) 重新运行全部三个操作；独立平移后的鞋带公式和线段长度和验证面积/周长。该数据是综合制图数据，不是测量真值。

</details>

`vector.buffer` 在投影单位为米的坐标参考系中对二维点、线和面建立缓冲区。指定正数 `distance_m`，可选每象限 1 至 64 个 `segments`（别名 `quad_segs`，默认 16）。GeoPackage 保留源属性和要素 ID，设置 `dissolve` 为真时输出一个合并要素。收据提供输入和输出哈希，以及经独立 OGR 读回核验的面积与扩展范围。

原生工具失败时，DSH 工具结果保留原始拒绝码。GIS 工作台据此引导修正输入，或暂停后续工作并等待复核。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `vector.buffer`、`vector.geometry.measure`、`vector.geometry.repair`、`vector.geometry.simplify` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 仅支持 Linux/Fedora x86_64；Windows 因描述符固定与资源限制尚未移植/验证而被明确拒绝。原生依赖再分发及完整传递许可/ABI 审核尚未验证；配置获准运行时时须保留系统 RPM 声明及源码义务。这是记录了外置运行时例外的有界模式 B 适配器，不是自包含可移植二进制发行。进程超时与预算不是抵御恶意代码的 OS 沙箱。最终检查后的任意同用户恶意改动仍要求可信工作区所有权。包不冻结源数据库触发器，也不执行任意 SQL。不依赖 Shapely。现有 `vector.buffer`、overlay、topology 和 spatial-join owner 不变。正式集成、完整 profile/PluginManager/HMR、测绘/科学及业务认证不在包测试的验证范围内。
