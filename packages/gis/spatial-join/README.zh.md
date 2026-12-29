---
description: "工作台组件 @deepseek-ai/dsh-gis-vector-spatial-join 的部署与使用说明。"
kind: package-bundle
---

# GIS 矢量空间连接

[English](README.md) | 中文

## 概述

可选插件 `gis-vector-spatial-join` 的 QGIS 变体版本为 1.0.0，通过 GIS 沙箱提供 `spatial.relate`。历史工具保持原状。

会话收据保留生产工具与插件标识、版本、模式版本、成功标记、会话与调用 ID 和输出摘要。交付时使用原调用 ID 和输出路径。两个 ID 均限 128 个字符，禁止控制字符。

## 目录

- [配置与部署](#configuration-and-deployment)
- [验证](#verification)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="configuration-and-deployment"></a>
## 配置与部署

在 Cordis Loader 中先挂载工具、原生执行器和本地子进程，再将 `python` 设为沙箱允许且装有 QGIS、osgeo 和 Qt 的工作进程解释器，例如 `/usr/bin/python3`。不支持的路径会返回 `CONFIG`。将 `workspaceRoot` 设为规范化的授权目录。每份文件上限为 128 MiB，每轮候选和匹配对各一百万，输入每侧及输出最多十万行，字段最多 128 个，超时最多 300 秒。调用方只能收紧配额。

宿主从卷根目录逐级核验路径，在 Windows 上保留盘符并使用带 QGIS、osgeo 和 Qt 的 Linux OCI 工作进程。直接测试时设置 `QT_QPA_PLATFORM=offscreen`，原生引擎自行配置。外部系统运行时要求和分发限制见[部署说明](deployment.json)。请单独部署 QGIS。

提供两份明确的文件与图层引用、模式、有方向的谓词、新输出和[模式参数](CONTRACT.md)。使用会话内相对路径及已关闭的 GeoPackage，拒绝链接、路径穿越和远程地址。明确字段、稳定键、边界、多匹配、空值及左连接策略。不会自动重投影或修复几何。

两个输入声明的坐标系 WKT 必须完全一致。收到 `CRS_MISMATCH` 时，请先将两个输入重投影到同一坐标系，再运行空间连接。字段标识符可含中文，首字符须为字母，每个名称连同前缀或自动生成的后缀不得超过 63 个 UTF-8 字节。图层名和 `b_prefix` 须使用 ASCII。交付时请为 GeoPackage 和 ZIP 选用 ASCII 文件名。

QGIS 索引插入或精确空间谓词计算失败时，发布前返回 `BACKEND_FAILED`。完整回执含元数据限 192 KiB，发布前核对请求和两轮质检。成功返回哈希、版本、字段、计数和 OGR 回读信息。每个输入的 `sha256` 标识工作区文件，`snapshotSha256` 对应输出记录引用的暂存快照摘要。若收到 `PUBLICATION_UNKNOWN`、`OUTCOME_UNKNOWN` 或 `CLEANUP_FAILED`，先停止后续操作，复核保留的路径、所有权和哈希后再重试。发布确认失败时保留已发布文件。清理时拒绝删除被替换的暂存目录。

<a id="verification"></a>
## 验证

使用部署方批准且装有 QGIS、osgeo 和 pytest 的 Python 解释器。将 `PYTHON` 设为该解释器路径，`READ_ONLY_HOST` 设为已构建的 Host 检出目录，`TEST_OUTPUT` 设为源码树外独立测试输出目录的绝对路径。

```sh
QT_QPA_PLATFORM=offscreen "$PYTHON" -m pytest -q packages/gis/spatial-join/tests
QT_QPA_PLATFORM=offscreen "$PYTHON" packages/gis/spatial-join/test-isolated.py --host "$READ_ONLY_HOST" --output "$TEST_OUTPUT"
```

脚本将源码复制到独立测试目录，以只读链接使用宿主依赖，检查声明、打包并比较后端哈希。从解压产物执行原生工具，覆盖取消、时限、卸载、来源变化与发布冲突。证据写在源码目录之外。

<a id="dev-note"></a>
## 开发备注

无。

## 工作流执行

空间关系工作进程申请一个 CPU 线程。工作流声明要求输入的坐标参考系和单位匹配。

<a id="model-experience"></a>
## 模型体验

### 空间关系结果

#### 模型看到的内容

返回状态、模式、谓词、输出路径、图层、摘要、要素数、指标及部分质检字段。先核对坐标系和谓词方向，估算左连接扇出。逐行读取左表，右表建索引，按右表 FID 排序。生产候选和回读候选分别计量。索引侧最多四百万属性单元，分组及归约器合计最多五十万个槽位。超限时缩小授权范围并复核跨区关系。

#### Token 影响

工具参数说明带来固定开销，每次调用追加摘要或错误。要素记录保存在 GeoPackage 中。

#### KV Cache 影响

追加回执保留请求前缀。路径、哈希和计数改变后缀，启停工具会改变参数说明列表。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 仅核验了 Linux QGIS 环境。OGR 从包围盒重建内存索引，但与 QGIS 共用 GEOS。完整配置回放、插件管理、Windows、依赖许可及科学适用性仍待验证。
