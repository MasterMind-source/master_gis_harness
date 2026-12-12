---
description: "当前 DSH profile 的 GIS 组合包选择只读预演。"
kind: "package-reference"
---

# @deepseek-ai/dsh-gis-plugin-activation

[English](README.md) | 中文

在受信任的 DSH 宿主 profile 启用默认关闭的 `gis-plugin-activation` 条目后，可调用 `ctx.gisPluginActivation`。服务读取原生 PluginManager 的组合包库存、Loader 状态及当前 profile。服务没有 GIS 插件依赖。

## Profile 预演

宿主运营方提供版本为 1 的映射和映射修订号，最多包含 128 个逻辑 GIS ID。每项包含 `id`、`binding`、`requires`、`optional` 和 `readiness`。绑定使用为该 profile 核准的精确 `{ bundle, rowId, moduleName }`，待实现的条目使用 `null`。就绪状态取 `not-required`、`ready`、`unavailable` 或 `unknown`，随映射数据一起提供。

对当前 profile 调用 `readActivationStatus({ kind: 'profile', id: profileName }, signal)`。返回值含映射摘要和当前实例绑定的快照 ID，并分别记录保存选择、启动装配和观察到的 Loader 阶段。缺失的 Loader 观测记为 `null`。

将返回的 ID 传给 `previewActivation({ scope, expectedSnapshot, enable, disable }, signal)`。两个列表使用互不重复的逻辑 ID，且至少一个列表非空。服务重新读取 profile 并拒绝过期 ID。启用闭包按必需依赖在前的顺序展示。缺失的可选依赖产生警告。存在阻断项时清空建议变更。停用预演保留其他已保留映射条目的依赖。建议变更限于原生无保护限制、无覆盖、恰有一个匹配声明条目且未观察到与其他层冲突的组合包。

结果给出供审阅的 profile 级组合包选择及该 profile 的活动 Session 数量。列表不会改变原生组合包的装配顺序。宿主未提供 HMR 时，结果标记需重启。宿主存在 HMR 时，预演中的生效方式保持未知。

## 模型体验

### 宿主预演

#### 模型能看到什么

无。受信任的宿主调用方直接访问服务。

#### Token 影响

无。

#### KV Cache 影响

无。

## 已知限制与后续工作

首版覆盖预演和读回。实际修改选择、安装、多条目和覆盖规划、实际 HMR 验证、Session 级启用及 Session 工具可见性检查留待后续验证。映射依赖和就绪证据的完整性由提供方负责。
