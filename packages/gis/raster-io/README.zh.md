---
description: "只读检查 ENVI 和 GeoTIFF，通过有界探测与稳定输入哈希生成描述信息。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-raster-io

[English](README.md) | 中文

## 概述

在 Session 工作目录与宿主授权根目录的交集内检查 ENVI、GeoTIFF 元数据。结果包含逐波段 NoData、CRS、旋转仿射边界及输入文件哈希。每个波段只探测一个像元，整景完整性和科学适用性仍未验证。本可选 bundle 默认禁用，管理员配置受控系统运行时和资源预算后才可启用。

## 目录

- [使用本包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [交互说明](#interaction-details)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

原生 bundle patch 提供一个禁用的 `gis-raster-io` 条目。[profile 示例](examples/profile.json) 声明 bundle 选择，不会直接激活工具。为条目配置绝对路径 `python`、规范化绝对路径数组 `trustedRoots`，以及正的有限整数 `maxFileBytes`、`maxCells`、`memoryBytes`、`timeoutMs`，再启用条目。现有默认 profile 不会自动选择本 bundle。包测试未验证 PluginManager 安装、profile 重启或 HMR。

| 配置 | 上限 | 含义 |
|---|---|---|
| maxFileBytes | 536870912 | 每个栅格源文件的字节上限；header 固定最多 65536 字节 |
| maxCells | 100000000 | 宽 × 高 × 波段数 |
| memoryBytes | 4294967296 | Worker 地址空间上限；至少 268435456；解码块上限为其八分之一 |
| timeoutMs | 180000 | 含启动时间的 Worker 截止期限 |

唯一 Tool 为 `raster.inspect`，参数示例：`{ "input": "input/scene.tif" }`。输入必须是工作目录内已存在的相对 `.dat`、`.tif` 或 `.tiff` 路径。ENVI 必须有同名 `.hdr`，波段数为 1–32，使用受支持的标准标量或复数类型，实际字节数须精确符合 header 声明（含 header offset）。支持 BSQ、BIL、BIP。拒绝源文件或目录符号链接、绝对路径、URI/VSI 路径、目录遍历、空路径分量、反斜线、管道符及 NUL。可读取区域为 Session cwd 与配置的可信根目录的交集。

成功结果包含合同规定的 descriptor 字段、显式可空元数据、文件 SHA-256 和时间戳。只有波段明确声明 NoData 为零时，零才表示 NoData。非有限 NoData 使用字符串 `NaN`、`Infinity` 或 `-Infinity`。边界由仿射变换后的四个外角计算；分辨率为两个像元轴向量的长度。ENVI 波长及单位属于 header 声明。忽略外部 PAM、world、overview、mask 旁车。缺少 CRS 或 transform 时保留 null，并列入 `missing`。

失败使用稳定的设计错误前缀，包括 `PATH`、`SYMLINK`、`OUTSIDE_WORKSPACE`、`INVALID_HEADER`、`SIZE_MISMATCH`、`INPUT_SIZE`、`INVALID_RASTER`、`INVALID_GEOREFERENCE`、`CHANGED`、`CANCELLED`、`TIMEOUT`、`CONTRACT`。像元超限时，`INPUT_SIZE` 通过 `error.info.metrics` 提供宽、高、包含全部波段的像元总数和上限。失败不发布 descriptor 或 GIS 文件。原生 Tool 调用与结果服务负责 Session 收据。取消和销毁会先等待 Worker 退出，再清理私有目录；无法确认退出时停用实例并保留现场，供宿主检查。

`input` 字段接受相对栅格路径、完整的 `gis_format_decode` 结果，或带 `artifact_kind: "geotiff"` 以及 `path` 和 `sha256`（也可放在唯一的 `files[0]` 中）的引用。发布解码栅格时使用 `.tif` 或 `.tiff` 扩展名。工作进程以源快照核对摘要，并在 `decodedSources` 记录已验证的引用和输入附带的源数据说明（`source_metadata`）。产物类型错误或摘要不匹配时，操作失败。

可选的 `memoryTierGiB` 在 `memoryBytes` 范围内为沙盒选择 1、2 或 4 GiB 内存档位。可选的 `stagingBytes` 独立于应用限额设置沙盒暂存空间配额。

<a id="understand-the-implementation"></a>

## 了解实现

<details>
<summary>实现细节</summary>

原生 Cordis 插件通过 ToolsService 注册一个 Tool，并复用现有 local subprocess provider。Linux 目录描述符与禁止跟随符号链接的打开方式在哈希及私有快照过程中固定输入身份。GDAL 只从私有目录以只读方式打开预期的 ENVI 或 GTiff driver。返回前再次核对源身份与哈希。后端从共享 `@deepseek-ai/dsh-raster-runtime` 包解析运行时，因此本插件不依赖其他 GIS 插件。[运行时要求与许可证限制](RUNTIME.md) 说明显式的系统运行时例外。

包内 Python 测试测量独立排列的 ENVI fixture 矩阵和公开 GDAL TIFF oracle。隔离构建脚本编译实际 peer 依赖闭包、生成声明、通过 tsdown 打包、运行 npm pack、核对 Python 资源哈希，并通过真实原生 ToolsService 和 Session 服务调用解包入口。测试输出和依赖安装均须放在任务独占目录。

</details>

<a id="interaction-details"></a>
## 交互说明

Tool 返回有界元数据，并提示每个波段只探测一个像元。它不转换、不重投影、不计算统计量，也不认证辐射量、日期、配准、云或森林真值。`science.radiometry` 始终为 `UNKNOWN`，其他科学状态均为 `UNVERIFIED`。

<a id="dev-note"></a>
## 开发备注

无。

## 工作流执行

栅格检查使用单线程工作进程预算。工作流声明将描述符视为只读报告，并要求输入栅格显式声明坐标参考系和单位。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `raster.inspect` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 执行目标为 Linux；Windows 为 UNTESTED。未认证整景解码、所有 ENVI 变种、所有 GeoTIFF codec、同 UID 恶意并发修改或网络文件系统原子性。每个 inspector 实例同一时刻只接收一个活动调用。系统 GDAL/libseccomp 及依赖的许可证、CVE 审核由部署方负责。元数据可读不代表科学或业务认证。
