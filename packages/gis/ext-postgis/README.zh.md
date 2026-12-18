---
description: "在核准的 PostGIS 点数据集中执行固定投影半径查询。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-ext-postgis

[English](README.md) | 中文

## 概述

在核准的 PostGIS 点数据集中执行固定投影半径查询。

## 目录

- [用法](#usage)
- [部署与调用](#deploy-and-call)
- [读回结果](#read-results)
- [交互说明](#interaction-details)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

此可选 Host 插件注册 `gis_ext_postgis.query`，只启用 `points_within_radius_v1`。[沙箱执行器](../sandbox-runner/README.zh.md)通过 Unix 套接字连接数据库。peer 角色 `gis_points_reader` 读取 `gis_harness` 库中的核准关系 `gis_approved.points_v1`。已验 Linux 环境为 Fedora 43 x86-64、PostgreSQL 18.6、PostGIS 3.6.4、Psycopg 3.2.13 和 libpq 18.0。

<a id="deploy-and-call"></a>
## 部署与调用

单独预配数据库及角色。Linux bubblewrap 使用可写 Session 工作区外的规范套接字路径。OCI 将 `socketPath` 设为 `container:<64 位十六进制容器 ID>/.s.PGSQL.<端口>`。运行中的 `gis-oci-cpu` 数据库角色在 `/pg` 挂载私有匿名本地卷。管理员和查询用户须使用不同的非零数字 UID，查询 UID 映射至只读 peer 角色。执行器仅将此套接字卷只读挂入查询容器，拒绝 Windows 共享目录及绑定挂载的套接字路径。

登记数据集引用、关系 OID、版本注释及排序后的坐标摘要。摘要对按 ID 升序的小端 int64 ID、Float64 X、Float64 Y 记录计算 SHA-256。关系最多 10,000 行，包含 bigint 主键与非空 EPSG:26918 二维 Point。按验收 SQL 核对专用角色、数据库 schema 和扩展的精确函数授权。

调用传入数据集引用、查询 ID、SRID 26918、以米为单位的有限东向和北向中心坐标、最大 10,000 米的正半径、1 至 1,000 的 ID 上限及新输出名。Host 必须授权写入 Session 工作区及 `runs` 目录。距离恰等于半径的点计入结果，ID 按升序输出为十进制字符串，显式报告截断。

<a id="read-results"></a>
## 读回结果

Worker 在同一个 `REPEATABLE READ READ ONLY` 事务中执行绑定参数的查询和独立距离复算，并确认回滚。插件原子发布 `matches.json` 与版本 1 收据，记录关系、模板、快照和产物身份。收据省略套接字路径和连接凭据。

同时允许一次请求。服务端语句上限为 3 秒，锁等待上限为 1.8 秒。Host 时限默认 9 秒。客户端地址空间限制为 512 MiB，Worker 只有回环网络接口。取消通过数据库协议发送，确认终态后回滚。状态未知时停止后续调用，等待部署复核。

<a id="interaction-details"></a>
## 交互说明

### 点半径查询

#### 模型可见内容

稳定匹配 ID、返回数量、截断、质控状态和产物引用。

#### Token 影响

结果 ID 数量有界，收据保存为文件。

#### KV Cache 影响

已启用工具的 Schema 加入请求头，结果进入普通工具调用历史。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `gis_ext_postgis.query` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- TCP/TLS 和远端凭据管理需另行验收。科学和业务适用性待验证。无密钥 SDK 重放使用显式启用的套接字部署。 [SDK 重放](../../../snapshots/sdk/gis-ext-postgis/snapshot.yml)
