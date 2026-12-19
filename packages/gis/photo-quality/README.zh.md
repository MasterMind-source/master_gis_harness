---
description: "结合影像清单核查 COLMAP 相机位姿与注册覆盖率。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-photo-quality

[English](README.md) | 中文

## 概述

结合影像清单核查 COLMAP 相机位姿与注册覆盖率。

## 目录

- [用法](#usage)
- [部署与调用](#deploy-and-invoke)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

`gis-photo-quality@0.1.0` registers `photo.quality.pose_audit`. It checks registration coverage and internal pose consistency for the published Drone Building Scans PINHOLE exports. GIS plugin package, tool and service dependencies are zero.

将 `assetRegistryRoot` 设为资产注册表目录即可启用已安装的配置。使用[内置配置](src/dataset-profile.json)作为 `dataset-profile` 包的 JSON 模板。选择已安装配置时，提供 `profileId`（包根目录下去掉扩展名的 JSON 文件名）、`profilePack` 和完整的 `assetSnapshotDigest`。省略这些字段时使用摘要固定的默认配置。显式选择时，回执记录快照摘要和配置文件的 SHA-256。

质量配置为已批准的 COLMAP PINHOLE 场景设定四元数容差、平移上限、主点偏移和最低配准比例。

<a id="deploy-and-invoke"></a>
## 部署与调用

Install the bundle in DSH 0.2.2-rc.1 with the native Session, sandbox policy, tools and local subprocess services. Enable it with an absolute canonical `workspaceRoot` and `inputs` entries containing the relative scene directory `path` and `sha256s` for `cameras.txt`, `images.txt` and `images.csv`. Store the original export and acquisition manifest under `assets/flat-roof` or `assets/shingle-roof`. Use the files from the pinned revision `19b3ce9cccf3e8fd414ff705f75d0f2105846fc1` and their approved digests. Create `runs/` and enable workspace writes. [Publisher and CC BY 4.0 data](https://github.com/Matt1Up/drone-building-scans-dataset/tree/19b3ce9cccf3e8fd414ff705f75d0f2105846fc1)

```json
{"input":"assets/shingle-roof","output":"runs/shingle-qc"}
```

The audit matches the registered image names to the manifest, verifies camera references and PINHOLE dimensions, and computes camera centers from the COLMAP world-to-camera poses. It publishes `summary.json`, `camera-centers.json` and a versioned `receipt.json`. The native model frame and publisher scale designation remain explicit. The receipt carries original source URLs, version and three input hashes. Credit Matthew Guertin when reusing the published data. [COLMAP coordinate convention](https://colmap.github.io/format.html)

The tested Linux x86-64 variant uses Node 24, CPython 3.14.5 with standard-library text and CSV readers, Bubblewrap and GNU coreutils. Worker input is limited to 250,000 bytes per file and 1,200 records, with a 30-second deadline. Existing output directories are protected. Cancellation waits for the worker to exit.

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Pose audit

#### 模型可见内容

`photo.quality.pose_audit` returns registration coverage, pose checks, measurement scope and references to camera centers and the receipt.

#### 令牌影响

The tool adds one declaration and a compact result. Individual centers and missing frame names stay in the outcome file.

#### KV 缓存影响

Invocations append tool results to the current Session. Enabling the bundle changes the tool declarations.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 发布数据中的观测行为空，无法据此核验重投影残差。
