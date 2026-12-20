---
description: "已授权 GeoPackage 点轨迹的可审计准备。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-trajectory

[English](README.md) | 中文

## 概述

已授权 GeoPackage 点轨迹的可审计准备。

## 目录

- [用法](#usage)
- [准备观测序列](#prepare-observations)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

在具备原生本地子进程服务、bubblewrap、GNU coreutils 和带 GDAL 的系统 Python 的 Linux Host 启用可选的 `gis-trajectory`。配置确切的 `gdalVersion`、规范路径 `workspaceRoot` 和授权的 `datasets`。每项登记包含工作区相对 GeoPackage 路径、图层，以及映射到源行、对象和观测时间的字符串字段。登记 WGS84 UTM EPSG 编码和以米计的东向、北向坐标许可范围。调用需要处于该工作区中且具有写权限的已挂载 Session。

<a id="prepare-observations"></a>
## 准备观测序列

`trajectory.prepare` 接收登记的资产 ID、图层、字段映射、重复策略、最多六位小数的正数秒数间隔、`outlier_policy: {mode: "flag_only"}`，以及工作区直属的新目录名。输入需要有限且非空的二维 Point 和显式时区的 RFC3339 时间。行和对象标识由字母或数字开头，可含字母、数字、点、下划线、冒号和连字符。服务处理处于回滚日志模式的稳定单文件数据库。

工具按对象、UTC 时刻和源行 ID 排序。`collapse_exact` 允许同对象同 UTC 时刻且坐标、业务属性完全一致的观测共享一个准备点。审计保留每条源记录的时间原值、行 ID 和处理决定。相邻观测间隔等于阈值时留在同一段。超过阈值或对象变化时开始新段，单点段同样保留。

回读通过后发布 `prepared.gpkg`、`segments.csv`、`audit.csv`、`qc.json` 和 `manifest.json`。执行进程在禁网沙箱中读取只读副本。输出目录通过 Linux 原子重命名提交，已存在的目的目录受保护。发布前失败会保留工作区原状。若进程退出或发布状态未知，工具保留暂存并暂停后续运行，待 Host 核查。 [SDK 重放场景](../../../snapshots/sdk/gis-trajectory/snapshot.yml)

<a id="dev-note"></a>
## 开发备注

无。

## 工作流执行

轨迹工作进程申请一个 CPU 线程。发布前，适配器核对清单和质检文件是否与返回的计数一致。模型摘要包含清单的摘要值和字节数。

<a id="model-experience"></a>
## 模型体验

### 轨迹准备

#### 模型可见内容

工具 schema，或只含状态、输出目录、统计、清单路径和科学状态的有界结果。失败通过原生工具错误返回。点位与源行 ID 留在产物中。

#### Token 影响

返回固定的概览，长度与准备点数量无关。

#### KV 缓存影响

启用时工具 schema 加入请求工具集合，摘要进入正常工具历史。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 首版提供投影到 WGS84 UTM 的点轨迹准备和结构质检。距离、速度、显式剔除、MovingPandas 停留识别和区域关系留待后续。后续分析应保留来源精度、采样方法、缺口和投影限制。
