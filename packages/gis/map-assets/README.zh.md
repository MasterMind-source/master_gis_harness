---
description: "将 GIS 资产包、内置默认符号及校验过的 Mapbox Maki 归档中的静态 SVG 发布到会话工作区。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-map-assets

[English](README.md) | 中文

## 概述

将 GIS 资产包、内置默认符号及校验过的 Mapbox Maki 归档中的静态 SVG 发布到会话工作区。

## 目录

- [用法](#usage)
- [部署与调用](#deploy-and-invoke)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

`gis-map-assets@0.1.0` registers `map.assets.import_maki`. It imports authentic, static SVG point-of-interest symbols from a pinned Maki release.

<a id="deploy-and-invoke"></a>
## 部署与调用

工具结果的 `output.path`、`output.sha256` 和 `output.sizeBytes` 描述 `manifest.json`。其他发布文件须逐项对照 `receipt.json` 核验。

Install the bundle in DSH 0.2.2-rc.1 with the native Session, sandbox policy, tools and local subprocess services. Enable the bundle with a canonical absolute `workspaceRoot` and a list of `inputs` containing the approved relative `path` and `sha256`. Place the [original Maki 8.2.0 archive](https://registry.npmjs.org/@mapbox/maki/-/maki-8.2.0.tgz) in `assets/`, create `runs/` and enable workspace writes. The supported archive digest is `f6e59156521117c311c0e73a6aeef8d5039daea9c7fbe1ff9264e18a3ebec87f`.

```json
{"input":"assets/maki-8.2.0.tgz","symbols":["hospital","airport","harbor"],"output":"runs/transport-symbols"}
```

Omit `symbols` to import all 215 icons. Use exact symbol identifiers without the `.svg` suffix. Output includes the original SVG bytes, the upstream `LICENSE.txt`, `manifest.json` and a versioned `receipt.json`. The manifest records per-symbol source, release, revision, author, license, redistribution and dimensions. Maki uses CC0-1.0. [Maki project](https://github.com/mapbox/maki) · [CC0 legal code](https://creativecommons.org/publicdomain/zero/1.0/legalcode)

The tested Linux x86-64 variant uses Node 24, CPython 3.14.5 with standard-library tar and XML readers, Bubblewrap and GNU coreutils. The isolated offline worker verifies source identity and accepts 15×15 static SVG paths. Input is limited to 1 MB and 300 archive entries, with a 30-second deadline. The tool publishes to a new directory and waits for worker exit when cancelled.

### 解析资产包符号

启用 `gis-asset-registry` 后，将 `registryRoot` 设置为注册表的规范根路径，即可访问资产包。`map.assets.resolve_symbols` 在每次调用时固定当前活动快照。传入 `assetSnapshotDigest` 可选择保留的历史快照。工作流指定快照时，冲突的参数会被拒绝。未配置注册表时，可使用内置 `point`、`line`、`polygon`。

```json
{"symbols":["point","transport:icons/station","@builtin:polygon"],"output":"runs/symbols"}
```

符号名为相对于资产包且省略 SVG 扩展名的文件路径，区分大小写。带包 ID 的名称指定单个包。无包前缀时，按包 ID 升序查找活动符号包，随后查找内置符号。离线 worker 只接收所选的已索引 SVG 文件，独立验证快照摘要和文件哈希，并使用 Expat 检查静态 SVG 子集。单次最多 256 个符号，每个文件最多 12,000 字节。`manifest.json` 记录发布文件和包摘要，`receipt.json` 记录 `gis.receipt.v2` 核验事实及文件哈希。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Maki asset import

#### 模型可见内容

`map.assets.import_maki` returns collection and license metadata, imported symbol names and references to the asset manifest and receipt.

#### 令牌影响

One tool declaration and the selected symbol names enter the context. SVG 几何留在工作区。快照解析增加一个工具声明，返回选中文件引用、快照摘要和经核验的数量。

#### KV 缓存影响

Each invocation appends a tool result to Session history. Enabling the bundle changes the tool declarations.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 快照导出支持静态 SVG 几何、分组、标题和描述。样式表、链接、外部资源、动画和其他活动内容会被拒绝。发布步骤验证字节和格式。制图及许可适用性取决于所选资产包。
