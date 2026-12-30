---
description: "使用已打断的 GeoPackage 道路构建可审计的有向图。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-network-build

[English](README.md) | 中文

## 概述

使用已打断的 GeoPackage 道路构建可审计的有向图。

## 目录

- [用法](#usage)
- [登记道路与选择代价](#register-roads-and-choose-costs)
- [读回版本化图包](#read-the-versioned-graph)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

用扁平的 `levels.valueMap` 将每个原始层级映射成整数字符串，例如 `{"0":"0"}`。桥梁使用正层级，隧道使用负层级，另行提供已登记的标志列。

此可选 Host 插件需要[发布配置](src/backend-profile.json)锁定的 Linux x86-64 后端，包括 CPython 3.14、PyQGIS、GDAL、GEOS 和 PROJ。工作进程接受 3.6.1 起的 NetworkX 3.x 正式版，并在图清单中记录实际加载的版本。如果构图进程加载的 NetworkX 版本与启动探测时不同，Host 会在发布前以 `BACKEND_UNAVAILABLE` 拒绝构图。OCI 使用镜像内的系统包。原生部署时，在解压后的包内运行 `python3.14 -m pip install --only-binary=:all: --require-hashes --target <backend-dir> -r lib/requirements.lock`，把 NetworkX 安装到独立目录。将 Session 工作区外的该规范绝对路径配置为 `backendRoot`。Host 使用原生本地子进程和 bubblewrap，工作进程禁网。GIS 插件依赖为零。

<a id="register-roads-and-choose-costs"></a>
## 登记道路与选择代价

在 `datasets` 中登记工作区相对的 GeoPackage 路径、图层、源 ID、层级和方向字段。有速度和桥隧标记时，批准对应的数值及离散字段。登记来源署名、URL、采集时间与转向声明。源 ID 为唯一文本，可使用字母、数字、点、下划线、冒号或连字符。使用米制 EPSG 投影及有限的二维线部件。层级映射把源字段值显式转换为 −99 到 99 的整数字符串。桥标记为 1 要求正层级，隧道标记为 1 要求负层级。省略桥隧字段时，按批准的层级判断拓扑。

调用 `network.build` 时提供已批准字段和方向映射。请求指向已获准访问的图层但字段不匹配时，拒绝消息会列出已登记字段。FWD 沿原几何，REV 反转几何，BOTH 生成两个有向弧，CLOSED 只计入源数据。 `PRENODED` 要求同层相交点都是两段的精确共同端点，跨层相交保持分离。共线重叠与线内部相交会拒绝。将 `snapToleranceM` 设为 0。坐标原样保留，`coordinatePrecisionM` 控制节点键精度。同层两个不同端点若生成相同键则拒绝。连接同一对端点的平行路径保留各自弧段。

长度代价使用平面线长，单位为米。时间代价使用长度除以已批准的正速度，支持 km/h 或 m/s，输出秒数。每条弧的单位长度代价恒定。调用时提供已批准的 `turns.status`，将 `input` 和 `layer` 设为 null，并使用 `uTurn: ALLOW`。`UNKNOWN` 输出 `TURN_RULES_UNKNOWN`。下游把图用于允许任意转向的分析前须核对声明。

默认允许 64,000 个源要素、24,000 个节点、64,000 条有向弧、300,000 个顶点和 500,000 次相交检查，输出总量限 64 MiB。请求可进一步收紧限额。

<a id="read-the-versioned-graph"></a>
## 读回版本化图包

在可写 Session 工作区准备实际的 `runs` 目录，用 `outputDir` 指定未使用的目录名。Host 回读核验后原子发布 `graph.gpkg`、`qc.json` 和 `manifest.json`。图包格式为 `gis-harness/network-graph@1.0`。下游使用 `nodes`、`arcs`、`turns` 和 `source_map` 四表前应核对版本、文件哈希与转向状态。双向弧均按原线部件顺序记录来源比例。弱连通和强连通分开统计，断连组件原样保留。

`graph_id` 是对[图包描述文件](src/graph-contract.json)列出的字段计算的 SHA-256。源数据使用 GeoPackage 哈希，文件项保留哈希和字节数。规范 UTF-8 JSON 使用 Python 3.14 的数字序列化、排序对象键和紧凑分隔符，排除目录路径及调用收据。代价、规则、输入、后端和文件字节变化都可能产生不同身份。节点与弧 ID 的有效范围为当前图版本。

<a id="dev-note"></a>
## 开发备注

无。

## 核验回读

worker 重新打开 graph.gpkg，从已写入的拓扑核算节点、有向弧和连通分量。会话回执将这些事实绑定到 GeoPackage 摘要。路径及可达性工具通过清单引用及其摘要读取路网。 资源代理按单线程 CPU 工作负载准入。

<a id="model-experience"></a>
## 模型体验

### 道路图构建

#### 模型看到的内容

工具 schema、图版本、清单引用、连通分量汇总和限制项。

#### Token 影响

结果包含有界汇总和工件身份。道路坐标和来源映射保存在 GeoPackage。

#### KV Cache 影响

启用的 schema 加入模型请求的工具集合。结果进入正常的工具历史。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 工具以零吸附容差校验已打断的线。自动打断、吸附、跨层连接弧、静态转向表导入、掉头禁止与路由留待后续。转向表为空。代价使用源速度和平面距离，科学状态为 `UNVERIFIED`。将 `DSH_GIS_NETWORK_BACKEND_DIR` 指向已安装的 NetworkX 目录可启用无密钥重放。 [SDK 重放](../../../snapshots/sdk/gis-network-build/snapshot.yml)
