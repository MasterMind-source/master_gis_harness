---
description: "工作台组件 @deepseek-ai/dsh-gis-spatial-db 的部署与使用说明。"
kind: package-bundle
---

# GIS 空间数据库

[English](README.md) | 中文

## 概述

按属性、边界框或平面距离查询主机批准的本地 GeoPackage。工具返回类型化记录、来源身份及新建 JSON 成果，不接受模型提供的路径、SQL 或数据库连接。

## 目录

- [部署](#deployment)
- [行为](#behavior)
- [Recipe 查询](#recipe-queries)
- [部署例外](#deployment-exception)
- [交互说明](#interaction-details)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="deployment"></a>
## 部署

主机提供系统 Python/GDAL/OGR、bubblewrap、不可变部署目录、授权工作区根目录、数据源根目录及不超过 30 秒的超时配置。bubblewrap 无法启动隔离 Python 或 GPKG 驱动无法导入时，插件拒绝注册。仅支持 Linux。目录文件和数据集是受信任的部署输入；管理员修改目录会改变授权能力，不代表用户权限确认。

```yaml
- id: gis-spatial-db
  name: '@deepseek-ai/dsh-gis-spatial-db'
  config:
    python: /usr/bin/python3
    bubblewrap: /usr/bin/bwrap
    catalog: /etc/gis-harness/spatial-db/catalog.json
    workspaceRoot: /srv/gis/workspaces
    runtimeRoot: /srv/gis/approved-data
    timeoutMs: 30000
```

目录将数据集和图层引用映射到相对 `.gpkg` 路径、SHA-256、版本、获准的 Native Session ID、整数主键和列类型白名单。目录由管理员拥有，仅服务账户可读。主机必须安装兼容的 GDAL/OGR Python bindings、SQLite、PROJ 资源及 bubblewrap。Fedora 验证使用 Python 3.14.5、GDAL 3.11.5、bubblewrap 0.11.0；动态依赖使用系统 RPM 授权且不随包再分发。Python 和 GDAL RPM 分别报告 Python-2.0.1 与 MIT 许可；包元数据并非法律审查结论。

<a id="behavior"></a>
## 行为

公开工具为 `gis_spatial_db.query`；`gis-schema-clean` 仍是唯一 `dataset.inspect` 所有者，本插件不注册 PostGIS 或任意 SQL 工具。目录批准属于主机信任，不冒充 `dataset.inspect`，也不是模型授予的权限。一个受管 worker 在隔离的用户、挂载、网络、IPC 和 PID 命名空间内运行，不绑定主机根目录。worker 只能读取 `/usr`、获准数据源快照及 backend 文件，并写入私有暂存区。平台不受支持、沙箱缺失或 GDAL 不可用时，插件在工具注册前失败。

主机以不跟随符号链接的目录描述符固定工作区和数据源，创建有大小限制的来源快照，并在运行前核对 SHA-256。`is_null` 不带 `value`；比较运算接收一个标量；`in` 接收 1 至 50 个标量。后端将值绑定到固定 SQLite 查询，以只读方式打开快照，并在发布前验证结果身份、类型、记录、QC 和成果哈希。输出必须是已认证 Session 工作区中的新 ASCII `.json` 文件，并以独占创建拒绝覆盖；失败时只删除本次创建的部分文件。取消或卸载会终止并等待受管进程后再清理暂存文件。

结果保留 NULL，并将有符号 64 位整数表示为十进制字符串。如果目录将整数主键列为获批字段，查询可以只返回该字段。结果最多返回 500 行，并用额外一行判断是否截断。输出 schema 为闭合对象；动态记录及列键在发布前依据请求和获批目录验证。

查询接受符合资源上限、未建立空间索引或使用 GDAL 3.11.5 默认 `gpkg_rtree_index` 结构的要素 GeoPackage。扩展声明、RTree 表、三个影子表和七个触发器必须与所声明几何列及整数主键对应的默认定义一致。查询不使用空间索引。其他扩展、其他虚拟表、视图，以及未声明、不完整或已修改的 RTree 对象都会在 GDAL 打开文件前被拒绝。

<a id="recipe-queries"></a>
## Recipe 查询

保留现有数据集、图层、列、属性筛选、行数上限及输出字段。增加 `recipe` 和所选 Recipe 的数值 `params`。省略所有 Recipe 字段即可执行原有属性查询。

| 内置 Recipe | 附加 `params` | 筛选与排序 |
| --- | --- | --- |
| `approved_attributes_v1` | 无 | 属性筛选，按主键排序 |
| `bbox_intersects_v1` | `west`、`south`、`east`、`north` | 几何与边界框相交，包含边界接触 |
| `bbox_within_v1` | `west`、`south`、`east`、`north` | 几何满足 OGC Within 谓词 |
| `within_distance_v1` | `x`、`y`、`maxDistance` | 平面距离不超过上限，按主键排序 |
| `nearest_v1` | `x`、`y`、`maxDistance` | 平面距离不超过上限，依次按距离和主键排序 |

使用图层的原生 X/Y 坐标和单位，边界值必须递增。坐标范围为 ±1,000,000,000，`maxDistance` 范围为 0–1,000,000,000。带 GEOS 的 GDAL 在获准的二维几何上计算空间谓词。SQLite 绑定参数，应用目录指定的属性筛选，并在只读事务中查询独立的私有副本。空间 Recipe 同样受 500 行和 1 秒查询时限约束。驱动拒绝存在活跃日志附属文件的数据。

使用[已安装的 Recipe 包](../asset-registry/README.zh.md)时，将 `assetRegistryRoot` 设为注册表的绝对根路径。调用传入根级清单 ID `recipe`、包 ID `recipePack` 和精确的 `assetSnapshotDigest`。版本 1 清单使用 `engine: spatial-db`，并将 `algorithm` 设为一个内置 ID。包内仅含根级 JSON 清单。清单必须将模板的全部参数声明为数值，可以收窄范围或设置默认值。内置调用若指定摘要，必须匹配随包发布的目录。

Host 和 worker 各自核对选定的快照与 Recipe 字节。原生收据沿用原有 `templateId`，供事实提取使用。显式 Recipe 调用在查询元数据中记录 `recipeAlgorithm`、`assetSnapshotDigest` 和 `recipeSha256`。工具拒绝原始 SQL、可执行内容、未声明的模板或参数。本地后端使用 SQLite 和 GDAL 读取 GeoPackage。

<a id="deployment-exception"></a>
## 部署例外

此次 Linux 验证使用外部 Fedora RPM，而非模式 B 的完整随包依赖：Python 3.14.5-1.fc43（Python-2.0.1）、gdal-libs/python3-gdal 3.11.5-1.fc43（MIT）及 bubblewrap 0.11.0-2.fc43（LGPL-2.0-or-later）。此例外需明确部署批准，不代表可移植独立发行。`pnpm pack` 会规范化压缩包中的 workspace 版本，但未发布的 DSH 依赖版本阻止离线 npm 安装；gate 将精确压缩包生产文件解压至隔离 node_modules 投影并单独报告，不作为包管理器安装验收通过。

<a id="interaction-details"></a>
## 交互说明

模型只能使用一个查询工具，接收有上限的结果及收据。DSH author-schema DSL 不支持 min/max/pattern 关键字，因此参数说明记录范围，运行时边界强制验证。不增加系统提示或隐蔽模型调用；返回记录使用正常工具结果上下文。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `gis_spatial_db.query` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 当前实测 Fedora GDAL 进程需要 768 MiB 虚拟地址空间上限；256 MiB `RLIMIT_AS` 会阻止 `libgdal.so.37` 映射。真实隔离预检会导入 GDAL 并验证该上限。此值高于设计提议的 256 MiB，需部署审核；预检 worker 会报告 RSS。
- 当前仅支持 Linux/bubblewrap。SELinux 策略集成、Fedora 版本支持策略、SBOM/许可证闭包、Windows 及科学/数值适用性尚未验证。
- 沙箱只暴露只读 `/usr`，不暴露工作区、目录文件或其他 home 目录。执行暂存区和发布成果由主机分开管理。
- PostGIS 仍归内部 `gis-ext-postgis` provider；此处不新增远端连接。`mcp-geopackage-sql` 仍延期。科学有效性为 `UNVERIFIED`。
- 打包内容声明 DSH workspace 依赖，依赖解析需要 DSH workspace；未验证直接从公共 registry 安装。
