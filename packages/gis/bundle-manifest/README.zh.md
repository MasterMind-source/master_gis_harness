---
description: "对照已安装资源预检 GIS 组合清单。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-bundle-manifest

[English](README.md) | 中文

## 概述

对照已安装资源预检 GIS 组合清单。

## 目录

- [用法](#usage)
- [清单版本 1.0](#manifest-version-10)
- [Business Profile compiler](#business-profile-compiler)
- [交互说明](#interaction-details)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

启动器为点云读写、过滤和表面生成配置工作区和资源上限。未单独配置路由时，路由沿用可达性工具的工作区和 NetworkX 运行目录。道路数据集与 PDAL 扩展授权仍由部署方提供。

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

This optional Cordis bundle exposes `ctx.gisBundleManifest.validateBundle(document, inventory, signal)`. The Host enables it explicitly. The service returns a preview of typed composition references, version conflicts, and dependency readiness within the supplied inventory.

<a id="manifest-version-10"></a>
## 清单版本 1.0

Pass parsed JSON from a trusted Host parser. A YAML consumer controls input size and rejects duplicate keys, custom tags and aliases before calling the service. The service accepts closed version 1.0 records bounded to 1,000 references and 256 KiB of normalized JSON. A combination can use the same ID in distinct entity types.

```yaml
schema_id: gis-harness/bundle
schema_version: "1.0"
id: bundle-project-intake
version: "0.1.0"
name: Project intake
includes_plugins: [gis-schema-clean]
optional_plugins: []
includes_skills: []
includes_pipeline_templates: []
optional_mcp_connectors: []
version_constraints:
  - type: plugin
    id: gis-schema-clean
    version: "0.1.0"
activation: {mode: explicit, scope: profile}
status: REVIEWED_METADATA
```

Each optional `version_constraints` entry pins one declared member to an exact SemVer. The Host supplies the `BundleInventory` v1 input. It covers the authorized subset of Plugin, Skill, Pipeline, and MCP references, with SHA-256 source revisions, coverage, UTC read times and explicit member state. For every available member it declares the required transitive references and any exact versions on those edges. The caller owns source authentication, freshness at collection, and filtering the inventory to the authorized scope. An inventory without trusted coverage cannot establish that a member is absent. A source read over 24 hours before the check yields an unknown outcome for affected dependencies.

The service reports `ready`, `partial`, `blocked` or `unknown`, with member JSON Pointers, source attribution and a versioned SHA-256 receipt for normalized inputs and the result. A known blocker on a required branch takes precedence over unknown required references. Optional branch issues are warnings. Recheck the scoped inventory before using a preflight to make an activation decision.

回执通过 `decisionSha256` 支持跨次预检比较决策。计算范围包括结果和观测来源，排除本次检查时间。`resultSha256` 覆盖完整的带时间戳结果。

## Business Profile compiler

[包声明](packs/)按归属划分本地目录。每次选择都带上共享底层，核心包与扩展包拥有其余插件。旗舰涵盖所有常规领域包，场景预设直接引用这些包。专业制图请选择 `gis-pack-cartography-pro`，兼容选项 `gis-pack-cartography` 解析为相同组合。`gis-pack-qgis` 拥有 QGIS Studio、布局桥接、Processing 和 QGIS Desktop MCP 分发文件。开发扩展必须直接选中并另传 `--authorize-geoai-dev`。旗舰拒绝此组合。实验室插件默认停用，须显式配置，CPU 脚本还须逐次独立审查。

运行 `node packages/gis/bundle-manifest/compile.mjs --compose gis-pack-vector-data gis-pack-remote-sensing` 查看排序后的分层清单和修订号。将 `--compose` 改为 `--patch`，生成供 `dsh --profile gis-core --patch <file>` 使用的本机补丁。补丁引用本工作树的构建文件，应私有保存。将 `GIS_PACK_CONFIG` 指向受信任的 JSON 文件，以已选插件 ID 为键提供完整部署配置。制图启动器补丁为已选套件提供经审查的 PyQGIS 设置。Processing 需要批准的可执行文件、版本和摘要。MCP 连接器需要另行配置端点和执行策略。选包本身不授予文件访问权。Windows 启动器补丁为仅以字节数配置内存的内置工作进程设置 2 GiB 的最低额度，并将内置的 30 秒工具时限延长至 60 秒。显式部署配置优先。

所有生成的 GIS 预设（含 Web 默认预设）和启动器覆盖层都在 Web 层之后启用自动压缩和 `/compact`，并保持旧版工具结果裁剪器禁用，以保留收据。在 `GIS_PACK_CONFIG` 中设置 `compaction-basic` 可传入压缩后端的 `modelPolicies` 等配置。

五个 GIS 预设和启动器覆盖层均设置 `web-search-deepseek.proxyLocked: true`，禁用 `web-deepseek-api`，设置 `web-fetch-http.publicOnly: true`，并启用[经批准的数据集下载](../../preset/gis-workbench-policy/README.zh.md#usage)。这些 GIS 配置均保持禁用 `tool-bash`、`tool-pwsh` 和 `ptc-runtime`。标准 `web-app` 沿用原有 Web 配置。

栅格检查和启动器配置的栅格代数使用 1 GiB 内存，流式栅格统计使用 2 GiB，地形表面建模使用 4 GiB。[沙箱运行器](../sandbox-runner/README.zh.md)默认分别分配 2、4 或 8 GiB 的私有磁盘暂存空间。输入和输出文件大小及各操作的工作量遵循对应适配器支持的上限。

基础包包含 `gis-workflow-dag`。每个 GIS Web 配置按所选包提供激活清单。五个预设均向 GIS 上下文桥提供 `bundleVersion` 和 `packRevision`。启动器 overlay 以组合后的选择替换该清单。

GIS 配置仅向 `gis-plugin-activation` 提供 `pluginManager`。Web 网关和文件路由无法访问该服务。插件管理界面和模型工具保持禁用。

Web 运行时要求三维转换配置数据集、坐标框架和表面，光谱分析配置已批准资产，三维 Web 配置输入，格式转换配置运行时清单。资产注册表要求资产目录或导入目录。通过受审配置档环境设置这些值，也可在受信任的插件配置中提供相应字段。

[可信启动器](../launcher-core/README.zh.md#host-policy)将同一套本地创作存储及公钥配置交给扩展激活、格式转换，以及选中 QGIS 包时的 Processing。这些设置优先于 `GIS_PACK_CONFIG` 中的消费方信任配置。格式转换运行时清单及获批的 Processing 可执行文件仍须按各消费方的要求配置。

两个 GeoAI 指南插件均归属 `gis-pack-geoai-dev`。开发包启动器补丁获得授权后，模型可按需加载五份 GeoAI 技能及五份核心技能。标准配置按任务选用部分技能。编译器限制每个配置和启动器补丁最多启用十份模型技能。

[profiles.json](profiles.json) 保留五套历史配置投影。用 `--check` 检查文件和依赖。无参数运行编译器会重新生成描述文件、补丁、`lib/index.json` 以及发现服务用于核对紧凑 JSON 清单的 SHA-256 摘要。`--pack-profiles` 输出四套历史分发目标。参见[离线验证](../../../scripts/gis-pack/README.zh.md)。

<a id="interaction-details"></a>
## 交互说明

The package contributes a Host service. A Host may present selected diagnostics or a receipt as text. It changes no model prompt, native Tool declaration, or KV-cache behavior by itself.

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

`@deepseek-ai/dsh-gis-bundle-manifest` 向宿主提供功能。调用方决定模型可见的内容。

#### 令牌影响

只有调用方加入请求的内容占用令牌。

#### KV 缓存影响

缓存复用取决于调用方的请求前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 宿主负责组装清单和解析输入，预检不写入配置。
