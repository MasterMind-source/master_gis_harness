---
description: "只读校验 GIS 执行计划，比较修订对后续步骤的影响。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-agent-planning

[English](README.md) | 中文

## 概述

只读校验 GIS 执行计划，比较修订对后续步骤的影响。

## 目录

- [用法](#usage)
- [准备计划](#prepare-a-plan)
- [比较修订](#compare-revisions)
- [观察与修正执行](#observe-and-correct-execution)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

A trusted Host consumer can validate a versioned GIS plan and compute which steps need reconsideration after a change. The optional bundle starts disabled. It uses the native Agent and Tool services.

<a id="prepare-a-plan"></a>
## 准备计划

Call `ctx.gisAgentPlanning.prepare(agent, toolSet, draft, signal)` with the actual live Agent and native step admission. A version 1 draft contains a plan ID, goal, up to 64 versioned artifact references and up to 32 steps. Each step identifies a native tool and its declaration hash, optional declared dependencies, typed bindings, explicit scalar literals, typed outputs and a receipt Schema with QC requirements. Use `planningToolSchemaSha256` with a native declaration to calculate the tool hash. Every numeric literal specifies a unit, including `unitless` when appropriate.

A binding names a declared string parameter and refers to either a versioned artifact or a typed output of another step. Output references imply dependencies. The service checks missing references, duplicate IDs, type mismatches and cycles. It checks admitted native tool declarations for required parameters and literal compatibility. Omitted step admission, unavailable tools, declaration drift and argument mismatches yield blockers, which propagate to their dependent steps. `READY_FOR_AGENT` records structural review for that call. Tool execution and authorization remain with the native Host.

<a id="compare-revisions"></a>
## 比较修订

Call `compare(agent, previous, next, expectedPreviousRevision, signal)` with both complete drafts and the earlier revision digest. The service rejects a stale digest or different plan ID. It returns added and removed steps, changed roots, transitively invalidated existing steps and structurally preserved steps. An input digest change reaches only its consumers and descendants. A goal change affects every surviving step. Re-run `prepare` against current native step admission before using a revised plan.

The integration layer retains the digest returned by `evidenceRevision` separately from its artifact manifest. Pass both revisions, branch, session and verified step receipts to `compareEvidence`. Bind tool and runtime versions, schema, parameter and QC fingerprints and output hashes to each step. Missing or untrusted evidence invalidates producers and descendants. Verified replacements invalidate prior consumers. Always repeat admission and permission checks before reuse.

<a id="observe-and-correct-execution"></a>
## 观察与修正执行

Call `observe` with the dispatched tool identity, settled native result, step ID and plan revision. The Host associates calls with steps and keeps the resulting execution-local observations. A completed observation carries the canonical receipt. A failed or cancelled observation carries the native error identity and a retry policy resolved from its code. Unknown codes stop automatic retry.

Call `replan` with a recorded `correct-input` failure and a corrected draft. The correction must change the failed step or its input revision without changing other roots or adding or removing steps. The comparison returns the exact downstream invalidation set. The Host must recheck admission with `prepare` and independently review preserved evidence before dispatching corrected work.

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Host planning

#### 模型可见内容

The package exposes a Host service. A trusted consumer may choose how to present the plan.

#### 令牌影响

The validation and revision comparison run locally.

#### KV 缓存影响

The service makes no prompt or tool declaration changes.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 调用方负责维护符号化的产物绑定，声明通过校验不能证明文件内容有效。
