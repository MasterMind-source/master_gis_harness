---
description: "用明确配置的本地 GDAL 和 PROJ 重投影二维 GeoPackage，并为宿主提供点坐标转换。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-coordinate

[English](README.md) | 中文

## 概述

支持传统横纵轴序下的 EPSG:4326 与 EPSG:32654 双向变换，UTM 18N 区内的矢量图层还可从 EPSG:4326 转为 EPSG:32618 或 EPSG:26918。有效二维图层保留属性和几何结构。回执含新路径、输入输出哈希、会话和调用标识以及完整回读检查。小批量点转换仅供宿主内部使用。坐标范围检查不能代表实测精度。

## 目录

- [使用本包](#use-this-package)
- [实现说明](#understand-the-implementation)
- [验证与样本](#validation-and-samples)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

启用整合包补丁中的 `gis-coordinate` 前，先配置 ToolsService、原生工具执行器和共享沙箱执行器。包测试在独立目录构建，通过只读链接使用已构建的 Host 依赖，并从解包产物执行原生插件。注册表安装和完整配置档激活尚未验证。应用通过 Host 的 `dsh` 配置档启动。

### 宿主配置

将本包与现有 Host 工具、原生执行器和共享沙箱执行器一同加入 `dsh` 配置档的覆盖配置。在 Host 构建或打包环境中解析本包及声明的工作区依赖。下面的配置项使用部署方管理的规范绝对路径。

```yaml
- id: gis-coordinate
  name: '@deepseek-ai/dsh-gis-coordinate'
  config:
    python: /usr/bin/python3
    projDatabase: /usr/share/proj/proj.db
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

### 系统 GDAL 和 PROJ

后端使用系统 GDAL、OGR、OSR 和 PROJ。后端选定 PROJ 操作后将流程固定到 OSR，由 OGR 写入 GeoPackage。独立进程重新打开输出，逐行检查几何结构、属性和顶点。执行和回读共用投影引擎，因此这些检查验证写入的内容，数值精度仍需独立核验。

已测环境使用 Node 24.18.0、位于 `/usr/bin/python3` 的 Python 3.14.5、GDAL 3.11.5、PROJ 9.6.2 和 `/usr/share/proj/proj.db`。Cordis 为 4.1.0，原生 Harness 依赖为 0.2.2-rc.1。隔离构建使用 TypeScript 6.0.3 和 esbuild 0.28.2。测试收据记录实际版本及数据库和源文件摘要。Fedora ABI 的全面兼容性、依赖漏洞和传递许可均需另行核验。

通过可信的系统发行版或受管环境安装 ABI 匹配的 Python 绑定、GDAL 库、PROJ 共享库和数据库。仅用 pip 安装 GDAL 的方式尚未验证。`test-isolated.py` 检查已安装的绑定，构建并打包本包，再用原生 Host 服务运行打包产物。缺少依赖时返回非零退出码。脚本以只读方式使用已安装的依赖和已构建的 Host 产物。GDAL 和 PROJ 主体采用 MIT 风格的许可证，部署方须另行核对驱动、SQLite 等依赖的许可条款。随附的 `PROJ-COPYING` 仅适用于所含样本。

### 输入、回执与拒绝条件

`vector.reproject` 只接受四个必填字符串 `input`、`layer`、`output`、`targetCrs`。转为 EPSG:32618 或 EPSG:26918 时，源图层须位于 UTM 18N 区内。系统按覆盖范围选择 NAD83 操作。渲染回执保留操作和数据库摘要，完整数据库元数据仅保存在原生执行值中。路径为会话内的相对路径，输出父目录须存在并使用新文件名。拒绝链接、路径穿越、网址和无法确认一致性的数据库版本。图层名以字母开头，最多 63 个字母、数字或下划线。

输入和输出各限 128 MiB，图层含 1 至 100000 个有效非空二维点、线、面或对应多部件要素。单几何最多 4000000 字节，整层 WKB 最多 64 MiB。拒绝列表等不支持的属性。经纬度范围为正负 180 度和正负 90 度，UTM 东坐标为 100000 至 900000 米，北坐标为 0 至 9400000 米。

内部点转换仅支持 EPSG:4326 与 EPSG:32654 双向变换。请求包含源与目标坐标系、`axisOrder: traditional_xy` 和 1 至 1000 对有限坐标。拒绝 Z/M、额外字段、相同或未知坐标系及部分结果。禁用联网、粗略变换和外部格网。

回执保留引擎与数据库版本、操作、摘要、时间戳、清理警告及任务标识。工具失败交给原生执行器，点服务失败返回错误且无坐标，只有 BUSY 可重试。发布状态不明时先核验所有权和哈希。

插件不向网络发送坐标。工具结果进入原生会话，点服务不自行记录坐标数组。公开证据中应避免敏感坐标和部署路径。


<a id="understand-the-implementation"></a>
## 实现说明

<details>
<summary>内部处理</summary>

[执行引擎](src/engine.ts)将[后端](src/backend.py)交给[共享执行器](../sandbox-runner/README.zh.md)运行。SQLite 在线备份冻结输入。独立只读进程逐行检查字段、属性、几何结构和每个顶点，容差为 0.001 米或 1e-8 度。验证通过后独占发布。

每个实例只处理一个操作，并发返回 BUSY。取消、超时或卸载会等待受管进程退出。[插件入口](src/index.ts)通过共享沙箱执行，卸载时移除工具。

点服务仅检查有限性和范围，误差占位值零不代表独立测量。操作精度来自后端元数据。科学适用性保留为 UNVERIFIED。

</details>


<a id="validation-and-samples"></a>
## 验证与样本

两个检查均使用安装了 pytest 的 Python 解释器。GIS 后端使用已配置的系统 Python。从已构建的宿主检出目录根运行。

```text
<python> -B -m pytest -p no:cacheprovider -q packages/gis/coordinate/tests
<python> packages/gis/coordinate/test-isolated.py --host <built-host> --output <output-directory>
```

脚本将本包复制到独立测试目录，以只读链接使用已构建的 Host 依赖，编译 TypeScript、生成 ESM、打包 npm 归档，并在解包后运行原生测试。脚本删除临时实例，并在 `coordinate-results.json` 记录退出码、运行时与依赖版本、产物与源文件摘要以及清理情况。这些测试验证本地打包产物的原生执行。完整配置档启动和依赖安装尚未验证。

[Python 测试](tests/test_coordinate.py)覆盖操作选择、Snyder USGS PP1395 独立算例（54 区中央经线附近的容差为 0.002 米），以及有意修改几何和属性后的质检。[原生测试](tests/native.test.mjs)通过 Cordis、ToolsService、原生执行器和子进程覆盖六种几何类型的双向变换、Session 授权、卸载、取消、超时、来源变化和并发输出冲突。测试启动器会暂时扣留真实后端结果，以便用原生服务观测竞态。

[样本清单](tests/data/sources.json)记录来源与 SHA-256 摘要。样本包含带[许可声明](tests/data/PROJ-COPYING)的 PROJ UTM 换带样本、Natural Earth 东京概化点与合成几何。独立测试对样本核对 Snyder 公式。工程精度取决于输入和部署。


<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护信息</summary>

暂无。

</details>

## 工作流执行

package.json 中的工作流声明要求输入和输出矢量端口显式提供坐标参考系和单位。重投影工作进程向资源调度器申请一个 CPU 线程。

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
## 已知限制与后续工作

- Windows 和科学认证尚未验证。
- 仅支持上述坐标变换及二维 GeoPackage，未覆盖格网、历元、垂直变换和栅格。
- 同引擎检查无法发现共同的数学缺陷，独立算例范围有限。
- 完整依赖和许可审查、通过包管理器及配置档安装、随附配置档的 Session 录制、Fedora 发行环境矩阵均需另行核验。原生测试使用 Host 签发的最小 Session 上下文，完整的交互式 Agent 生命周期尚未验证。
