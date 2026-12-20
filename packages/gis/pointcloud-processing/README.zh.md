---
description: "工作台组件 @deepseek-ai/dsh-gis-pointcloud-processing 的部署与使用说明。"
kind: package-bundle
---

# 点云处理

[English](README.md) | 中文

## 概述

`gis-pointcloud-processing` 独占 Tool `pointcloud.filter`。首个可执行切片对工作区相对路径中的未压缩 LAS 1.2、point format 0 文件按 `Z` 或 `Intensity` 执行一次含边界的 PDAL 范围筛选，并生成新 LAS。仅接受 PDAL 2.9.3 Release。

## 目录

- [配置](#configuration)
- [输入与输出](#input-and-output)
- [交互说明](#interaction-details)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="configuration"></a>
## 配置

通过 Host Cordis profile 装载 `cordis.patch.yml`；其中默认禁用。各限制均为必填；运行时上限为输入/输出各 64 MiB、100 万点及单次 120 秒。

| 字段 | 要求 |
| --- | --- |
| `python` | 规范化绝对 Python 可执行文件路径。 |
| `workspaceRoot` | 规范化绝对授权工作区根路径。 |
| `maxFileBytes` | 1 至 67,108,864 的整数。 |
| `maxPoints` | 1 至 1,000,000 的整数。 |
| `timeoutMs` | 1 至 120,000 的整数。 |

<a id="input-and-output"></a>
## 输入与输出

输入、输出路径均须位于已存在的工作区目录中且为规范相对路径。拒绝符号链接、路径穿越、外部链接、硬链接输入、已存在的目标、压缩文件、COPC 文件名、其他 LAS 版本或点格式、VLR、额外维度、记录数不一致、未知维度、未知字段以及非有限或反向边界。发布前复核输入字节与目录身份。沙箱执行器通过独占重命名提交经校验的输出。

受管 Linux 子进程采用受限文件系统、禁网 seccomp 规则、内存/地址空间和输出文件限制、固定环境与 PDAL 2.9.3 范围 recipe。若无法确认进程退出或发布状态，后续调用将停止，需检查工作区。提交前取消或超时不会留下目标文件。

backend 使用 PDAL 重开结果、扫描每条 LAS 记录，核验保留记录完全一致、点数、坐标编码和 XYZ bounds，并记录输入/输出 SHA-256、大小、路径、范围参数、Session/call 身份及 PDAL 二进制哈希。工程 QC 不声称被删除的点属于噪声；科学验证状态为 `UNVERIFIED`。

结果记录 LAS 的比例和偏移。此 LAS 格式没有空间参考记录，坐标参考系统和坐标单位均为 null。`gis.receipt.v2` 事实根据核验过的记录报告保留和移除的点数。

<a id="interaction-details"></a>
## 交互说明

输入单个 LAS、新输出路径、一个维度及含边界的上下限。结果包含输入和输出哈希、点数、XYZ bounds、backend 身份、固定 recipe 编号及 LAS 回读 QC。范围筛选会改变点集，不能据此认证科学适用性。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `pointcloud.filter` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 输入仅支持上述精确格式，其他 LAS 版本、记录、元数据与坐标参考信息均不在支持范围。范围两端均包含。统计/半径滤波、下采样、任意 pipeline、URL、LAZ、COPC、分类与表面生成均未注册。本环境仅运行 Fedora 43 的 PDAL 2.9.3；发行许可闭包与科学适用性尚未验证。
