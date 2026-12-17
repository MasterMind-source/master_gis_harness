---
description: "用明确配置的本地 GDAL 和 PROJ 重投影二维 GeoPackage，并为宿主提供点坐标转换。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-gis-coordinate

[English](README.md) | 中文

## 概要

支持传统横纵轴序下的 EPSG:4326 与 EPSG:32654 双向变换，矢量图层还支持从 EPSG:4326 转为 EPSG:26918。有效二维图层保留属性和几何结构。回执含新路径、输入输出哈希、会话和调用标识以及完整回读检查。小批量点转换仅供宿主内部使用。坐标范围检查不能代表实测精度。

## 目录

- [使用本包](#use-this-package)
- [实现说明](#understand-the-implementation)
- [验证与样本](#validation-and-samples)
- [模型体验](#model-experience)
- [已知限制与延后工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

<a id="use-this-package"></a>

## 使用本包

启用组合补丁中的 `gis-coordinate` 前，先配置 ToolsService、原生工具执行器和本地子进程。隔离测试从压缩包运行插件，未覆盖注册表安装或完整配置激活。本包没有独立启动器。

### 宿主配置

在宿主构建环境中解析工作区依赖，在部署配置中设置规范绝对路径。不要把任务目录写入共享配置。

```yaml
- id: gis-coordinate
  name: '@deepseek-ai/dsh-gis-coordinate'
  config:
    python: /absolute/path/to/python-with-osgeo
    projDatabase: /absolute/path/to/proj.db
    workspaceRoot: /absolute/permitted/workspaces
    timeoutMs: 30000
```

| 字段 | 要求 | 含义 |
|---|---|---|
| `python` | 必填 | 可在隔离模式导入 `osgeo` 的解释器绝对路径。 |
| `projDatabase` | 必填 | 操作选择与 OSR 使用同一份 `proj.db`。 |
| `workspaceRoot` | 必填 | 包含授权会话工作区、无符号链接的规范目录。 |
| `timeoutMs` | 默认 30000 | 取值 1 至 120000 毫秒，覆盖校验、进程、质检和发布。 |

原生执行器提供会话工作目录、会话与调用标识和取消信号。配置根目录和会话目录同时限制文件操作。内部服务 `gisCoordinate.coordinateTransformPoints` 只能接受宿主签发的执行上下文。

### 外部依赖例外 B

使用系统 GDAL、OGR、OSR 和 PROJ。选定的 PROJ 操作固定到 OSR，OGR 写入后重新打开并逐行检查。执行与质检使用相同的投影数学实现。

已测环境包括 Node 24.18.0、Python 3.14.5、GDAL 3.11.5、PROJ 9.6.2、Cordis 4.1.0 和宿主 0.2.2-rc.1。构建使用 TypeScript 6.0.3 和 esbuild 0.28.2。数据库为 `/usr/share/proj/proj.db`。

部署方需提供 ABI 匹配的库、数据库和 Python 绑定，并核对驱动、SQLite 等依赖许可。隔离脚本只检查本机环境，依赖缺失会失败。样本的 PROJ 许可文件仅适用于该样本。

### 输入、回执与拒绝条件

`vector.reproject` 只接受四个必填字符串 `input`、`layer`、`output`、`targetCrs`。转为 EPSG:26918 时，源图层须位于 UTM 18N 区内，系统按覆盖范围选择 NAD83 操作。渲染回执保留操作和数据库摘要，完整数据库元数据仅保存在原生执行值中。路径为会话内的相对路径，输出父目录须存在并使用新文件名。拒绝链接、路径穿越、网址和事务附属文件。图层名以字母开头，最多 63 个字母、数字或下划线。

输入和输出各限 128 MiB，图层含 1 至 100000 个有效非空二维点、线、面或对应多部件要素。单几何最多 4000000 字节，整层 WKB 最多 64 MiB。拒绝列表等不支持的属性。经纬度范围为正负 180 度和正负 90 度，UTM 东坐标为 100000 至 900000 米，北坐标为 0 至 9400000 米。

内部点转换仅支持 EPSG:4326 与 EPSG:32654 双向变换。请求包含源与目标坐标系、`axisOrder: traditional_xy` 和 1 至 1000 对有限坐标。拒绝 Z/M、额外字段、相同或未知坐标系及部分结果。禁用联网、粗略变换和外部格网。

回执保留引擎与数据库版本、操作、摘要、时间戳、清理警告及任务标识。工具失败交给原生执行器，点服务失败返回错误且无坐标，只有 BUSY 可重试。发布状态不明时先核验所有权和哈希。

插件不向网络发送坐标。工具结果进入原生会话，点服务不自行记录坐标数组。公开证据中应避免敏感坐标和部署路径。

<a id="understand-the-implementation"></a>

## 实现说明

<details>
<summary>内部处理</summary>

[执行引擎](src/engine.ts)在私有目录创建快照，经本地子进程运行[后端](src/backend.py)，复制结果并逐行检查字段、属性、几何结构及顶点，容差为 0.001 米或 1e-8 度。发布前复核来源哈希，以硬链接独占发布。文件描述符、设备号和 inode 用于校验来源、输出和临时项。后端通过专用描述符写入创建标识。身份异常保留现场并报告 CLEANUP_OWNERSHIP，发布后状态不明报告 PUBLICATION_UNKNOWN。操作期间须排除同用户并发替换文件的情况，恢复前先核验资源。

每个实例只处理一个操作，并发返回 BUSY。取消、超时或卸载会等待受管进程退出。[插件入口](src/index.ts)只接受本地子进程服务，卸载时移除工具。

点服务仅检查有限性和范围，误差占位值零不代表独立测量。操作精度来自后端元数据。科学适用性保留为 UNVERIFIED。

</details>

<a id="validation-and-samples"></a>

## 验证与样本

在宿主工作树中使用验收解释器，GIS 后端仍采用单独配置的系统 Python。

```text
<acceptance-python> -B -m pytest -p no:cacheprovider -q packages/gis/coordinate/tests
<acceptance-python> packages/gis/coordinate/test-isolated.py --host <host-worktree> --output <task-output>/native-finish
```

隔离脚本只复制当前包，以只读方式解析宿主依赖，编译、打包后从解压产物执行测试并记录版本、摘要、退出码和清理情况。

[Python 测试](tests/test_coordinate.py)包含操作选择、Snyder 独立算例及属性和几何变异检查。[原生测试](tests/native.test.mjs)覆盖六种几何类型、双向变换、授权、取消、超时、来源变化和输出冲突。

[样本清单](tests/data/sources.json)记录来源与 SHA-256。D1 将 PROJ 的 UTM 样本平移到 54 带，附带[许可声明](tests/data/PROJ-COPYING)。D2 是 Natural Earth 的东京概化点，D0 为合成数据。这些样本不能代表任意工程工作负载。

<a id="model-experience"></a>

## 模型体验

### 有界重投影

#### 模型看到的内容

工具提供四个字符串参数，返回新文件回执或原生错误。先确认区带、轴序和单位，核对宿主的要素、文件与 WKB 配额。超时最多 120 秒。保留原件，按 FID 核对字段和每个顶点，独立测量残差。取消或失败后先检查临时资源与发布状态。

#### Token 影响

请求包含工具参数说明，每次调用追加回执。插件不向提示词附加几何数据，也不发起后台模型请求。

#### KV Cache 影响

固定的工具说明可复用前缀，参数、哈希、路径和时间戳会改变追加内容。

<a id="known-limitations-and-deferred-work"></a>

## 已知限制与延后工作

- 需要 Linux 描述符与硬链接。Windows 和科学认证尚未验证。
- 仅支持上述坐标变换及二维 GeoPackage，未覆盖格网、历元、垂直变换和栅格。
- 同引擎检查无法发现共同的数学缺陷，独立算例范围有限。
- 依赖与许可、完整配置安装和交互会话生命周期仍需另行验证。

<a id="dev-note"></a>

### 开发备注

<details>
<summary>维护信息</summary>

暂无。

</details>
