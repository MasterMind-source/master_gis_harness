---
description: "使用本地 JSON 或固定的资产注册表快照检查地图技术规范。"
kind: package-bundle
---

# GIS 地图规范预检查

[English](README.md) | 中文

## 概述

检查 PNG 地图及其 JSON 元数据。可用工作区规则文件或固定版本的注册表规则包检查图像尺寸和必需元数据。预检查始终将法律状态报告为 `UNKNOWN`。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

`map.compliance_check` 接收工作区相对路径 `map`（PNG）和 `metadata`（JSON）。可提供原有的工作区 `rules` 文件，或同时提供 `rulePack: { packId, file }` 与 `assetSnapshotDigest`。将 `registryRoot` 设为宿主资产注册表目录。安装并激活纯数据 `rule-pack` 后即可取得其快照摘要。宿主与沙箱分别核验同一不可变快照及 JSON 字节。工作流固定的快照摘要须与请求一致。

规则包文件声明 `schemaVersion: 1`、`ruleSetId`、可选的 `ruleSetVersion`，以及 1–64 条 ID 互异的规则。`technical` 规则可用 `png_dimensions` 配合整数 `expected.width` 和 `expected.height`，或用 `metadata_required` 配合字面字段名 `field`。技术条件不满足时默认返回 `FAIL`，设为 `severity: warn` 时返回 `WARN`。`legal` 规则使用 `type: human_review`。规则文件仅包含数据。

即使所有技术检查通过，报告和工具结果也总是明确设置 `summary.legalStatus` 为 `UNKNOWN`、`summary.reviewRequired` 为 `true`。法定决定及审图批准须由具备权限的人员另行作出。

配置宿主 `trustedRoots`、Linux 工作进程路径及原生资源限额。回读后，工具向可写会话发布新的 `compliance-report.json`。`gis.receipt.v2` 结果标明生产插件及版本，并将技术检查计数绑定到已核验的报告 SHA-256。快照或规则校验失败时，目标保持原样。工作进程失败时会提供固定的错误代码、阶段和原因，由宿主显示。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `map.compliance_check` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 可用性取决于当前配置及其工作区权限。
