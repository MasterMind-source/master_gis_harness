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

Linux 单卡宿主通过 `superviseGpu` 调用[固定训练监护器](host/gpu.py)。监护器和 [GeoAI 训练器](../geoai-lab/README.zh.md#dev-note)同时固定本地镜像 ID 和训练器 SHA-256。检测评测器使用独立固定的 CPU 镜像，经标准输出返回 JSON。仅开放 GPU 0，使用无网只读容器、相等的内存与内存加交换上限和 64 个进程上限。监护器占用 `/var/tmp/gis-oci-gpu-0`，监控失效时保留隔离标记。人工检查并清理关联容器、确认 NVML 上下文释放后，运维人员才能运行 `python3 -IB host/gpu.py --operator-unlock`。该命令复查设备与容器。

`withSandbox(spec, signal, inspect)` 为可信 GIS 适配器管理一次事务。适配器授权规范化工作区，指定包内 Python 程序、相对输入路径、字节配额、合并取消与超时的信号及完整产物集。省略目标时只支持探测或内存结果。宿主须提供带 SQLite 的 Python 3.13 以上版本，可通过 `GIS_HOST_PYTHON` 覆盖系统解释器。

`GIS_SANDBOX_MODE` 在 Linux 默认使用 `L1_BWRAP`，其他系统默认使用 `L1_OCI`。容器引擎通过 `GIS_OCI_ENGINE=docker` 或 `podman` 指定。默认使用本地预置的 `gis-oci-cpu:v7` 镜像，SAGA 使用 `gis-oci-saga:v7`。核准的运行库目录须与工作区分开。Linux 按适配器指定的路径只读挂载，OCI 要求镜像内预置相应资源。宿主助手确认退出并移除无网容器后才返回工作结果。OCI 仅允许 `time-cube`、`stat-pattern` 和 `stat-regression` 选择各自的 `/opt/venvs/<包名>/bin/python3`。缺少相应环境时任务失败。

在 Linux 上，wheel 解压空间受包内配置的 `privateTmpBytes` 限制。ODM 只读挂载获准镜像的 `usr`、`code`、`etc/alternatives` 和 `etc/fonts` 目录，分别限制 `/tmp` 和 `/tmp/datasets`。限额无效或运行时目录为符号链接时拒绝启动。

适配器用 `runStaged` 处理私有数据目录，用 `publishArtifacts` 发布核验后的整组结果。需要 JSON 任务文件的工作程序使用 `withWorkspace`，由适配器声明输入字段和目标。消费端在临时目录重建相对路径，只导出指定结果。发布前另起一次只读运行，核验暂存文件。

构建路网时，`runStaged` 将包内的 `graph-contract.json` 纳入工作进程文件哈希核验。启动探测和计算均需要该文件。

三维转换探测与计算需要包内经过哈希核验的 `model-contract.json`。宿主通过 `publishArtifacts` 整组发布时，场景资源等文件可位于一级子目录内。辅助进程固定各级目录，在独占发布前核对完整文件清单、字节和身份。工作进程输出仍限单层文件名。

通过 `job.input` 读取冻结输入，用 `job.prepare` 添加派生数据，再调用 `job.run(request)`。工作进程从标准输入接收 JSON，只读访问 `/app` 和 `/input`，拥有私有 `/tmp` 和初始为空的 `/output`。后续调用只读打开首轮结果以独立检查。核验响应后，用 `job.artifact` 添加宿主生成的报告。回调返回后执行最终检查和同卷独占重命名，抛出异常可阻止发布。

<a id="data-integrity"></a>
## 数据完整性

助手逐级固定目录句柄，拒绝链接及特殊文件，校验来源身份、修改时间以及 Windows 创建时间或 POSIX 状态变更时间，流式计算 SHA-256，并绑定 Shapefile 伴生文件。GeoPackage 始终通过 SQLite 在线备份。原件摘要为 `sourceSha256`，含已提交 WAL 数据的消费快照摘要为 `sha256`。仅在同一事务内按摘要复用至少 16 MiB 的私有副本。消费端在运行工作程序前复核清单及哈希。

归档或按签名引用文件时，`exactBytes` 会拒绝存在活动日志或 WAL 的数据库，并在 SQLite 校验后再次核对原件字节。已授权的数据目录可以通过 `sourceRoot` 与发布目录分开指定。

提交决策前取消、超时、工作失败、容器 OOM 或质检拒绝均清理暂存。开始独占重命名后等待结果。若返回 `CLEANUP_FAILED`、`PUBLICATION_UNKNOWN` 或 `OUTCOME_UNKNOWN`，重试前须检查目标、暂存所有权与容器状态。

<a id="dev-note"></a>
## 开发备注

在仓库根目录运行 `node scripts/verify-gis-sandbox-adoption.ts`，检查生产入口、工作程序命令、依赖和工程引用。检查需要 Node 24、TypeScript 和 Python 3。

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
