---
description: "工作台组件 @deepseek-ai/dsh-gis-map-compliance 的部署与使用说明。"
kind: package-bundle
---

# GIS 地图规范预检查

[English](README.md) | 中文

## 概述

工作台组件 @deepseek-ai/dsh-gis-map-compliance 的部署与使用说明。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

首期 `map.compliance_check` 对地图 PNG、元数据和版本化规则集执行技术质量检查，并为法律或法域规则显式返回 `UNKNOWN`，要求人工复核。它不会出具法定审图批准。

当前支持的技术规则包括 PNG 尺寸和元数据字段存在性。规则集必须声明 `schemaVersion`、`ruleSetId` 和规则来源信息。输出报告记录输入哈希、规则集版本、每条检查的 `PASS`、`FAIL` 或 `UNKNOWN` 结果，以及是否需要人工复核。

`trustedRoots` 使用宿主目录。即使宿主是 Windows，`python` 和 `qgisPrefix` 也须使用 Linux 工作环境的绝对路径。配置 PyQGIS 版本和资源限额。完成回执提供输入、输出的 SHA-256，供预览、项目关联和交付使用。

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
