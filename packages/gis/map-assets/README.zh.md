---
description: "将校验过的 Mapbox Maki SVG 符号集导入会话工作区。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-map-assets

[English](README.md) | 中文

## 概述

将校验过的 Mapbox Maki SVG 符号集导入会话工作区。

## 目录

- [用法](#usage)
- [部署与调用](#deploy-and-invoke)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

`gis-map-assets@0.1.0` registers `map.assets.import_maki`. It imports authentic, static SVG point-of-interest symbols from a pinned Maki release. GIS plugin package, tool and service dependencies are zero.

<a id="deploy-and-invoke"></a>
## 部署与调用

工具结果的 `output.path`、`output.sha256` 和 `output.sizeBytes` 描述 `manifest.json`。其他发布文件须逐项对照 `receipt.json` 核验。

Install the bundle in DSH 0.2.2-rc.1 with the native Session, sandbox policy, tools and local subprocess services. Enable the bundle with a canonical absolute `workspaceRoot` and a list of `inputs` containing the approved relative `path` and `sha256`. Place the [original Maki 8.2.0 archive](https://registry.npmjs.org/@mapbox/maki/-/maki-8.2.0.tgz) in `assets/`, create `runs/` and enable workspace writes. The supported archive digest is `f6e59156521117c311c0e73a6aeef8d5039daea9c7fbe1ff9264e18a3ebec87f`.

```json
{"input":"assets/maki-8.2.0.tgz","symbols":["hospital","airport","harbor"],"output":"runs/transport-symbols"}
```

Omit `symbols` to import all 215 icons. Use exact symbol identifiers without the `.svg` suffix. Output includes the original SVG bytes, the upstream `LICENSE.txt`, `manifest.json` and a versioned `receipt.json`. The manifest records per-symbol source, release, revision, author, license, redistribution and dimensions. Maki uses CC0-1.0. [Maki project](https://github.com/mapbox/maki) · [CC0 legal code](https://creativecommons.org/publicdomain/zero/1.0/legalcode)

The tested Linux x86-64 variant uses Node 24, CPython 3.14.5 with standard-library tar and XML readers, Bubblewrap and GNU coreutils. The isolated offline worker verifies source identity and accepts 15×15 static SVG paths. Input is limited to 1 MB and 300 archive entries, with a 30-second deadline. The tool publishes to a new directory and waits for worker exit when cancelled.

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Maki asset import

#### 模型可见内容

`map.assets.import_maki` returns collection and license metadata, imported symbol names and references to the asset manifest and receipt.

#### 令牌影响

One tool declaration and the selected symbol names enter the context. SVG geometry stays in the workspace.

#### KV 缓存影响

Each invocation appends a tool result to Session history. Enabling the bundle changes the tool declarations.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 限指定版本的静态 SVG，不转换 QML 或 SLD 样式。
