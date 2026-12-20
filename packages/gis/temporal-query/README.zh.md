---
description: "对已授权本地 SQLite 数据执行有界的半开时间查询。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-temporal-query

[English](README.md) | 中文

## 概述

对已授权本地 SQLite 数据执行有界的半开时间查询。

## 目录

- [用法](#usage)
- [查询约定](#query-contract)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

在具备原生本地子进程服务、带 SQLite 的系统 Python 和 bubblewrap 的 Linux Host 上启用可选的 `gis-temporal-query` 条目。管理员在条目中登记规范的 `workspaceRoot` 与最多 64 个 `datasets`。每项登记包含 ID、工作区相对的 `.sqlite` 或 `.gpkg` 路径、普通表名、整数 rowid 主键和获准返回的字段。瞬时查询登记 `timeField`，有效期查询登记 `validFrom` 与 `validTo`。仅在数据源明确用 NULL 表示有效期无上界时配置 `allowOpenEnd: true`。调用方需要处于该工作区中已挂载的 Session。

<a id="query-contract"></a>
## 查询约定

`temporal.query_features` 接收 schema 版本 `1`、登记的数据集 ID 和字段、时间谓词、时间窗，以及 1 至 1000 的页大小。未使用的字段选择器传 null。两端都需要带已知时区偏移的 RFC3339 时间，最多 6 位小数。后端统一转换为 UTC 微秒。`timestamp_in_window` 包含起点，排除终点。`validity_overlaps` 要求两个半开区间存在交集。`validity_contains_window` 允许边界相等。无时区、未知零偏移、无效日期和空区间会导致调用失败。

工具返回扫描上限内的准确匹配总数、一页授权属性、源文件与页面哈希和 UTC 时间窗。排序使用 UTC 起点和整数主键。ID 与超过 JavaScript 安全整数范围的整数用十进制字符串表示。使用同一 Session 和同一查询携带游标继续翻页，页大小可以调整。源文件哈希、条件、Session 或插件实例变化都会使游标失效。查询使用已授权 SQLite 文件的稳定只读副本。请使用处于回滚日志模式且无活动旁车文件的单文件快照。

通过部署配置设置 `maxSourceBytes`、`maxRows`、`maxResultBytes` 和 `timeoutMs`。数据或单页超限时返回 `QUERY_LIMIT_EXCEEDED`，可缩小页大小或登记较小的快照。子进程在无网络的隔离环境中读取只读副本。取消等待子进程确认退出。退出状态未知时，Host 保留私有临时文件并停用后续查询，直到核查运行时。 [SDK 重放场景](../../../snapshots/sdk/gis-temporal-query/snapshot.yml)

<a id="dev-note"></a>
## 开发备注

无。

## 工作流执行

SQLite 查询工作进程申请一个 CPU 线程。工作流声明从已批准的源快照返回非空间要素属性。

<a id="model-experience"></a>
## 模型体验

### 时间查询

#### 模型可见内容

工具 schema 和包含匹配计数、UTC 时间、授权属性、来源标识及续页游标的 JSON 页。失败通过原生工具执行结果返回可处理的错误信息。

#### Token 影响

每次查询在对话中增加一个有界结果或错误。页大小与部署字节预算约束返回的 JSON。

#### KV 缓存影响

启用时，固定的工具 schema 进入请求的工具集合，结果页进入正常工具历史。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 首版支持已批准的本地 SQLite 属性查询。GeoPackage 几何不进入属性结果。空间谓词、CRS 转换、产物发布和 PostGIS 留待后续。Host 在返回结果前核对扫描上限内的所有时间字段，结果描述数据源提供的时间戳。
