---
description: "提供栅格处理共用的 Python 和 GDAL 运行资源。"
kind: package-reference
---

# @deepseek-ai/dsh-raster-runtime

[English](README.md) | 中文

## 概述

提供栅格处理共用的 Python 和 GDAL 运行资源。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

这个内部资源包提供 Python/GDAL 栅格描述、快照、网格比较和独占写入功能，不注册 Cordis 入口、工具或服务。

`gis-raster-io`、`gis-raster-grid` 和 `gis-raster-algebra` 通过[沙箱执行器](../sandbox-runner/README.zh.md)加载此 Python 资源。执行器核验操作模块和输入，只读检查整组结果并负责发布。可选的 Fedora 许可证清单通过 Python 绑定读取 RPM 数据库。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

`@deepseek-ai/dsh-raster-runtime` 向宿主提供功能。调用方决定模型可见的内容。

#### 令牌影响

只有调用方加入请求的内容占用令牌。

#### KV 缓存影响

缓存复用取决于调用方的请求前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 内部资源包不能独立挂载为工具。
