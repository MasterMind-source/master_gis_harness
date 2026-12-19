---
description: "使用 COLMAP 在 CPU 上提取特征、匹配图像和重建稀疏模型。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-ext-colmap

[English](README.md) | 中文

## 概述

使用 COLMAP 在 CPU 上提取特征、匹配图像和重建稀疏模型。

## 目录

- [用法](#usage)
- [部署](#deployment)
- [交互说明](#interaction-details)
- [配方选择](#recipe-selection)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

Use `ext.colmap.match_database` to extract SIFT features, match image pairs and verify geometry with COLMAP 4.2.1 on CPU. The optional bundle starts disabled.

<a id="deployment"></a>
## 部署

Set `workspaceRoot` to the exact Session workspace and `runtimeRoot` to a separate directory holding the two wheels pinned by the packaged backend profile. The Linux x86-64 variant requires CPython 3.14, bubblewrap, GNU Coreutils and the local managed subprocess runtime. Provide a `datasets` entry with an ID, source, license, one PINHOLE camera and two to six distinct JPEGs. Each image has an `assets/`-relative path and lowercase SHA-256. The shared camera uses original integer pixel dimensions and explicit `fx`, `fy`, `cx`, `cy` in pixels. The worker verifies the pinned wheels before import and runs without network access. The operator provisions the wheels separately under their respective licenses.

<a id="interaction-details"></a>
## 交互说明

Supply the operator-approved `dataset_ref` and an unused `output_name` under the Session's existing `runs/` directory. The tool runs one bounded foreground call and publishes `matches.db`, `summary.json` and `receipt.json` as one directory. The result gives the image and match counts and output references. It leaves the database and detailed evidence in the workspace. Missing authorization, changed inputs and absence of a verified pair return errors before publication. The receipt records the input and output hashes and the actual backend. The published database has an empty pose-prior table.

<a id="recipe-selection"></a>
## 配方选择

选择 `feature_extractor` 获得特征数据库，选择 `exhaustive_matcher` 或 `sequential_matcher` 获得通过校验的图像对，选择 `mapper` 获得二进制稀疏模型，选择 `model_analyzer` 获得模型计数，或选择 `model_converter` 获得文本模型。重建配方从已批准的 JPEG 开始，调用固定版本的 CPU PyCOLMAP 操作。

调用时传入 `recipeId`、工具定义中显示的内置 `assetSnapshotDigest` 和可选 `parameters`。使用外部配方包时，先在部署配置中设置 `assetRegistryRoot` 并提供资产注册表，再使用包中的配方 ID 和对应快照 SHA-256。Host 与工作进程分别核验该版本。外部配方可为已声明的操作设置默认值和边界，每个值仍须满足适配器上限。收据记录配方 ID、配方哈希和快照摘要。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `ext.colmap.match_database` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 配方检查结构一致性，科学质量仍记为未验证。相机标定、稠密重建、GPU 版本、后台任务和其他相机模型需要单独验证。配方接受使用同一 PINHOLE 相机的图像集。
