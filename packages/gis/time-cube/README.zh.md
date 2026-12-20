---
description: "将对齐的 GeoTIFF 观测聚合为可审计的 NetCDF 时间立方体。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-time-cube

[English](README.md) | 中文

## 概述

将对齐的 GeoTIFF 观测聚合为可审计的 NetCDF 时间立方体。

## 目录

- [用法](#usage)
- [登记观测并选择时间桶](#register-observations-and-choose-time-bins)
- [读回结果](#read-the-result)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

此可选 Host 插件使用发布的 CPython 3.14 Linux x86-64 wheel 锁。在解压后的包内运行 `python3.14 -m pip install --only-binary=:all: --require-hashes --target <backend-dir> -r lib/requirements.cp314-linux-x86_64.lock`。将 Session 工作区外的该规范目录配置为 `backendRoot`。Host 使用原生本地子进程和 bubblewrap 运行锁定后端，环境禁网并只读挂载输入。插件的 GIS 插件依赖为零。在 `L1_OCI` 下，工作进程从 `gis-oci-cpu:v7` 内的 `/opt/venvs/time-cube` 加载并核验依赖。

<a id="register-observations-and-choose-time-bins"></a>
## 登记观测并选择时间桶

在 `assets` 中批准工作区相对的 GeoTIFF 路径、波段、UTC 采集时刻、变量、单位、测量类型和配对掩膜 ID。在 `masks` 中批准对应的单波段 UInt8 GeoTIFF，像元取值为 0 或 1，并记录质量规则。统一使用北向上的面积像元，所有输入的尺寸、仿射变换、受支持的显式坐标系、比例和偏移保持一致。部署方负责配对和数据准备。

`cube.aggregate_rasters` 接收每期观测的资产和 QA ID、波段和匹配的 RFC3339 采集时刻。固定 UTC 窗口采用 `[start,end)`，窗口长度须被整数秒步长整除。选择有效样本计数 `count` 或等权均值 `mean`，并设置 `min_valid`。先统计源 NoData 和无效像元，再按 QA 排除。只有达到最小样本数的像元才有聚合值。四个观测量变量分别记录每像元的总样本数、有效数、QA 排除数和 NoData 数，空时间桶的样本数为零。

<a id="read-the-result"></a>
## 读回结果

在可写 Session 工作区准备实际的 `runs` 目录，用 `output_dir` 指定一个未使用的目录名。Host 回读核验 NetCDF 的坐标轴、数值和观测量，再同时发布 `cube.nc`、`qa.tif`、`qc.json` 和 `manifest.json`。清单记录源文件和掩膜哈希、QA 规则、网格、时间上下界和后端身份。部署限制观测数、像元数、桶数、字节数和时限。发布前取消时确认子进程退出并清理暂存。 [SDK 重放场景](../../../snapshots/sdk/gis-time-cube/snapshot.yml)

UInt16 QA GeoTIFF 保留源网格。每个 UTC 时间桶依次提供四个波段（`n_total`、`n_valid`、`n_excluded_qa`、`n_nodata`）。波段说明以从零开始的桶序号结尾。零表示计数。工作进程使用锁定 wheel 自带的投影数据库，在发布前核对坐标系、仿射变换和每个像元的计数。

<a id="dev-note"></a>
每条观测中的 `asset_ref` 和 `qa_ref`接受工作区相对路径、完整的 `gis_format_decode` 回执或精简的 GeoTIFF 引用。仍可使用登记 ID。文件路径必须唯一匹配一条登记记录。精简引用包含 `artifact_kind: "geotiff"`，并直接提供一组 `path` 和 `sha256`，也可将这组字段放在 `files[0]`。配方在读取前校验文件哈希，并在 `decodedSources` 中记录已核验的引用和解码元数据。现有数据授权和科学输入要求继续适用。部署配置可将沙箱的 `memoryTierGiB` 设为 1、2 或 4，并将 `stagingBytes` 设为正整数。

执行自定义时间立方体算子时，调用 `gis_extension_run_operator` 并设置 `capability_tag: "time_cube"`，以选择唯一匹配的已批准算子。如果已选定该标签下获批的 `extension_id`，则省略 `capability_tag`。通过 `snapshot_id` 固定版本，在 `inputs` 中将别名映射到解码产物路径，在 `params` 中传入算法参数。

## 开发备注

无。

## 核验回读

worker 按采集时间聚合，为各有效像元维护运行均值。回读核验 NetCDF 的 CF 元数据、时间边界、数值和支持计数，并检查对应的 QA GeoTIFF。会话回执将时间箱数、合格观测数及无支持像元数绑定到 cube.nc。 资源代理按单线程 CPU 工作负载准入。

<a id="model-experience"></a>
## 模型体验

### 对齐栅格聚合

#### 模型看到的内容

启用的工具 schema，以及包含变量、单位、时间轴、观测量汇总和立方体、QA 栅格与清单路径的结果。

#### Token 影响

返回值大小有上限，独立于栅格和时间轴规模。数组保存在 NetCDF 工件中。

#### KV Cache 影响

启用的 schema 加入模型请求的工具集合。结果进入正常的工具历史。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 首版接收已对齐的 GeoTIFF，提供有效样本计数和等权均值。对齐、单位换算、带时长权重的求和、点事件覆盖和时间桶比较留待后续。每个研究仍需审查其采样覆盖与 QA 规则。科学状态为 `UNVERIFIED`。将 `DSH_GIS_CUBE_BACKEND_DIR` 指向已安装的后端目录可启用无密钥重放。
