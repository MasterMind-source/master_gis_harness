---
description: "根据宿主提供的证据评估能力复用，生成供审查的插件规格。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-agent-plugin-creation

[English](README.md) | 中文

## 概述

根据宿主提供的证据评估能力复用，生成供审查的插件规格。

## 目录

- [用法](#usage)
- [审查能力](#review-a-capability)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

A trusted Host consumer can evaluate whether an existing GIS tool fits a request or produce a versioned specification for review. The optional bundle starts disabled. It uses the native Agent and Tool services.

<a id="review-a-capability"></a>
## 审查能力

Call `ctx.gisAgentPluginCreation.propose(agent, toolSet, brief, review, signal)` with the actual live Agent and the native admission for its current step. The version 1 brief names a capability and optional candidate. The trusted Host supplies a version 1 review for that Session and capability, with scoped search evidence, reviewed capability observations and known identifiers already in use. Evidence has an ID, kind and SHA-256. The caller checks authenticity and authorization before supplying it.

The service returns `REUSE_RECOMMENDED` when an observed suitable tool remains admitted with the reviewed native declaration hash. Calculate that hash with `creationToolSchemaSha256`. A suitable but unavailable tool or unknown fit yields `BLOCKED`. A request for a new specification needs reviewed scoped coverage and a search evidence reference.

A reviewable candidate supplies a proposed ID, an unused Tool name, bounded object-rooted input and output Schema JSON, coordinate and NoData policy, unit, licence evidence, resource ceilings, dependencies and QC checks. Schemas use the native DSH subset. The brief includes source-integrity, negative-case and result-readback checks. GIS plugin dependencies and collisions block the proposal. A successful specification records read-only source access, exclusive output intent and a required receipt. Its status is `REVIEW_REQUIRED`; the versioned handoff records the existing A/B/C verification stages for Main.

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Host review

#### 模型可见内容

The package exposes a Host service. A trusted Host consumer chooses what review evidence to present.

#### 令牌影响

Evaluation runs locally on the bounded review and proposed contract.

#### KV 缓存影响

The service makes no changes to prompts or Tool declarations.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 结论仅适用于所提供的证据，提案不会自动安装插件。
