---
description: "在隔离环境中运行 GIS 计算，核验后独占发布整组产物。"
kind: package-library
---

# @deepseek-ai/dsh-gis-sandbox-runner

[English](README.md) | 中文

## 概述

GIS 适配器通过 `withSandbox` 在私有快照上执行计算。宿主在提交前检查源文件身份、产物摘要和适配器的读回结果。目标已存在时，原有内容保持不变。

## 目录

- [用法](#usage)
- [数据完整性](#data-integrity)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与待办工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

`withSandbox(spec, signal, inspect)` 为可信 GIS 适配器管理一次事务。适配器授权规范化工作区，指定包内 Python 程序、相对输入路径、字节配额、合并取消与超时的信号及完整产物集。省略目标时只支持探测或内存结果。宿主须提供带 SQLite 的 Python 3.13 以上版本，可通过 `GIS_HOST_PYTHON` 覆盖系统解释器。

`GIS_SANDBOX_MODE` 在 Linux 默认使用 `L1_BWRAP`，其他系统默认使用 `L1_OCI`。容器引擎通过 `GIS_OCI_ENGINE=docker` 或 `podman` 指定，五个适配器使用本地预置的 `gis-oci-cpu` 镜像。宿主助手执行固定的无网命令，确认退出并移除具名容器后才返回工作结果。模型凭据与宿主工作区均留在宿主。

通过 `job.input` 读取冻结输入，用 `job.prepare` 添加派生数据，再调用 `job.run(request)`。工作进程从标准输入接收 JSON，只读访问 `/app` 和 `/input`，拥有私有 `/tmp` 和初始为空的 `/output`。后续调用只读打开首轮结果以独立检查。核验响应后，用 `job.artifact` 添加宿主生成的报告。回调返回后执行最终检查和同卷独占重命名，抛出异常可阻止发布。

<a id="data-integrity"></a>
## 数据完整性

助手逐级固定目录句柄，拒绝链接及特殊文件，校验来源身份与时间戳，流式计算 SHA-256，并绑定 Shapefile 伴生文件。GeoPackage 始终通过 SQLite 在线备份。原件摘要为 `sourceSha256`，含已提交 WAL 数据的消费快照摘要为 `sha256`。仅在同一事务内按摘要复用至少 16 MiB 的私有副本。消费端在运行工作程序前复核清单及哈希。

提交决策前取消、超时、工作失败、容器 OOM 或质检拒绝均清理暂存。开始独占重命名后等待结果。若返回 `CLEANUP_FAILED`、`PUBLICATION_UNKNOWN` 或 `OUTCOME_UNKNOWN`，重试前须检查目标、暂存所有权与容器状态。

<a id="dev-note"></a>
## 开发备注

[试点测试](tests/pilots.test.mjs)在两种模式下使用相同的已批准 QGIS 和 PDAL 二进制文件。请确保这些文件的摘要和光谱运行时版本与部署镜像一致。

<a id="model-experience"></a>
## 模型体验

### 适配器执行

#### 模型可见内容

模型看到适配器提供的工具和回执。例如，`withSandbox` 发布 GeoPackage 后，坐标适配器返回 `vector.reproject` 已核验的输出信息。

#### 令牌影响

执行器不增加提示或工具声明。

#### KV 缓存影响

执行器不增加模型输入。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与待办工作

- 使用可信宿主、本地容器引擎及支持可靠 inode 元数据和原子独占重命名的私有工作区。须防止同用户篡改助手或暂存目录。任一宿主进程存活时可以清理对端意外退出后的资源。整机掉电后须在重启任务前检查遗留目录与容器。Windows 与 macOS 须单独验证。
