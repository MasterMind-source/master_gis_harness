---
description: "在当前 Session 中有界查询原生 GIS 来源链及生产者证据。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-provenance-evidence

[English](README.md) | 中文

## 概述

通过 `gis.provenance.query` 查看已记录的 GIS 输入、输出、参数、版本和生产者 QC。可选 profile 层只读已有 Session 事件和授权文件，不写生产文件或替代 Session 存储。哈希匹配只核验字节；独立 QC 与科学认证保持未验证。

对身份匹配的 vector.reproject 收据，查询支持当前会话目录内的绝对输入与输出路径。请用收据原路径选择产物。符号链接和路径穿越仍会被拒绝。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

可选组合补丁为 [cordis.patch.yml](cordis.patch.yml)。宿主必须已有 Tools、Session persistence、fs、workspace-files provider，资源上限由补丁显式配置。跨 Session 查询在持久化查找前拒绝，调用者不能提交授权根目录。本包不进入默认 profile。隔离测试验证打包包发现、原生 profile 组合与 PluginManager 库存；registry 安装和 live HMR 未验证。

只有白名单内的版本组合可绑定。Linux 固定普通文件描述符计算摘要，每块至多 64 KiB，单件至多 256 MiB。maxHashBytes 按查询跨页累计，默认补丁为 16 MiB，最高 512 MiB。偏移零开始新查询。同一活动 Session 跨查询和插件重载共享 1 GiB，拒绝并发查询。timeoutMs 默认和上限均为 120000。

选择器为 `session`、`tool`（精确 callId）、`artifact`（callId 与精确记录输出路径，可附 hash）、`evidence`（callId 与返回的精确结果字段，可附 hash）。分页用 `offset`、`limit`，后续页携带返回的 `revision`；生产者证据改变时拒绝并返回 `STALE_PAGE`。查询自身持久化事件不使该生产者 revision 失效。每页重新鉴权。重复 callId 为歧义，证据缺失或格式错误保持未知。

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节</summary>

原生 `tool/call` 参数与 `tool/result` 消息定位已有生产记录。文件完整性核验前，收据必须匹配 Session、call 和 tool。显式执行 state/status 字段必须全部表示成功完成；失败、非终态或未知状态不能授权收据绑定或 hash 核验。当前成功生产者收据可缺省可选状态字段。生产者 validationStatus 与 QC 仍是独立声明。密钥类参数递归脱敏，体积有界。路径敏感参数字段（包括 input/output/source/report 单复数字段族）通过嵌套对象和数组保留脱敏上下文；路径字符串在展示前被隐藏，只有授权收据关联可显示路径。输出含原结果字段指针、原收据文本摘要、实际记录版本、授权文件关联和独立列出的生产者 QC 声明。不支持的收据不会成为已核验成果。设计中五类 Ref 仅保留语义视图，不增加公开身份或 DTO。

每个文件关联通过原生 fs 包含关系及符号链接检查，由 workspace-files 在固定描述符读取前后重新授权。SHA-256 计算前、中、后核对 freshness token。改变、缺失、缺 hash、拒绝均有明确状态。插件不启动进程、不安装 GIS 后端、不写 sidecar 日志。执行成功、生产者 QC、独立 QC、科学认证分开；生产者 `readbackPassed` 不提升为独立或科学 PASS。

</details>

<a id="dev-note"></a>
## 开发备注

在仓库根目录运行 `python3 -B -m pytest -p no:cacheprovider -q packages/gis/provenance-evidence/tests/test_gate.py`。将 `GIS_PROVENANCE_EVIDENCE` 设为任务输出目录。宿主默认为当前检出目录，可用 `GIS_PROVENANCE_HOST` 覆盖。如果 pytest 解释器缺少 GDAL/OGR，请设置 `GIS_BACKEND_PYTHON`。Gate 使用已安装原生 TypeScript/tsdown，打包插件、启动隔离原生 profile，并记录新的 schema-clean 真实结果。历史执行范围、哈希与清理见 [DEVELOPMENT_REPORT.md](DEVELOPMENT_REPORT.md)。

已记录的 `map.produce` 调用提供以哈希绑定的制图样式和栅格输入，以及 PNG 输出。查询继续支持现有布局与样式收据。

<a id="model-experience"></a>
## 模型体验

### 证据查询

#### 模型看到的内容

唯一 `gis.provenance.query` Tool 返回有界结构化页，包括原生 call/result 指针、脱敏参数、记录版本、来源文件关联和生产者声明。不返回 Session 对话或完整 Tool 结果。通过已有 loop 调用时，查询结果由原生机制记录；本插件不追加平行记录。

#### Token 影响

输出随请求页大小与配置字节上限增长，不注册 prompt 段或上下文注入。打包原生验收保存实际导出的 Tool schema。

#### KV Cache 影响

启用可选 bundle 时增加 Tool 声明；查询不修改已有请求前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 识别当前 schema-clean、topology、geometry、overlay、`spatial.relate`、`vector.reproject`、`map.export_layout`、`map.create_style` 和 `raster.zonal_statistics` 收据，并兼容已有 preview 适配器中的历史 buffer/clip/count/inspection 名称。Topology before/after hash 与多输入数组保留真实来源字段。分区统计还按精确工具名将 `zones` GeoPackage 及其记录 hash 投影为输入，不解释报告或改变样本值。样式收据仅用于视觉表达，遵循共享 schemaVersion 1 契约（有限递增边界、有序分类、互异可打印标签及小写唯一颜色）。其他收据不识别；生产者未记录算法版本时为 UNKNOWN。哈希匹配只确认生产声明中的字节一致性，不证明作者真实性或算法正确。外部 URL 和跨 Session 不支持。

- Session persistence 在 open 前提供物理体积，之后提供有界逻辑读取。后端可能在 open 时解码完整压缩日志；原生 API 没有有界解码预检。插件拒绝缺失体积元数据或超限逻辑结果，但不声称解码前硬内存上限。不保留投影缓存。缺失或未授权路径被隐藏；参数键名和字符串保守脱敏不能识别无害键名下的所有密钥。授权探测与版本 token 不保证抵御同用户恶意进程竞争替换目录。Windows、live HMR、registry 安装、全仓构建和科学有效性均未验证。
