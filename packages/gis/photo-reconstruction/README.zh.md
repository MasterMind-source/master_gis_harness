---
description: "从已核验位姿的影像准备去畸变的 COLMAP 工作区。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-photo-reconstruction

[English](README.md) | 中文

## 概述

从已核验位姿的影像准备去畸变的 COLMAP 工作区。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

Enable the optional bundle in the DSH Host to register `photo.prepare_mvs`. Configure a canonical writable Session workspace, a separate wheel directory, and approved datasets. Each dataset supplies an ID, source, license, three to six JPEGs and a single COLMAP text model. Pin assets with relative paths under `assets/` and SHA-256 digests. Use distinct flat JPEG basenames matching the model image names. The `model` map has `cameras`, `images` and `points3D` entries, each with the canonical filename and an approved digest. Document the source of the poses and tracks in `modelSource`.

This recipe accepts single-sensor COLMAP text models in a local arbitrary-scale frame. Input cameras use `PINHOLE` or `SIMPLE_RADIAL`. Every input photo must be registered with observations in the supplied model. Camera intrinsics and observations use COLMAP image pixels. World-to-camera poses and XYZ coordinates retain the input gauge.

Run with an approved `dataset_ref` and unused `output_name`. The CPU worker undistorts JPEGs to pinhole cameras with bilinear sampling, zero requested blank margin and a 1,600-pixel maximum side. It remaps sparse observations and preserves points, poses and tracks. The Host verifies the generated model and images, then publishes `images/`, `sparse/`, `summary.json` and `receipt.json` together in `runs/<output_name>/`. The output uses the five-file COLMAP text format. The receipt binds file identities, execution parameters and the source frame.

工作进程以 `images-` 或 `sparse-` 为暂存文件名添加前缀。宿主核对影像和模型文件清单，确认无遗漏或多余文件后才恢复两级目录结构并发布。

Provision the exact CPU PyCOLMAP 4.2.1 and NumPy 2.4.6 wheels listed in `backend-profile.json`, separately from this package. The Host uses Linux x86-64, CPython 3.14, bubblewrap and GNU mv with exclusive rename support. Keep the workspace and wheel directories separate. The backend runs with single-thread intent, a private writable staging area and no network.

径向模型在存储影像的范围内必须单调。工作进程重新读取 COLMAP 模型，核验轨迹关联的观测逆映射回原位置的误差不超过 0.01 像素。`evidence` 记录实测最大重映射误差和准备好的文件摘要。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### Preparation results

#### 模型可见内容

`photo.prepare_mvs` receives an approved `dataset_ref` and an unused `output_name`. It returns the input and output camera types, image dimensions before and after preparation, downstream validation status, sparse point and track counts, the local frame and product references.

#### 令牌影响

Tool admission adds a fixed declaration and each run adds a result bounded to six image records. Images and sparse model rows stay in artifacts.

#### KV 缓存影响

The declaration and completed tool results enter Session history. The worker performs local CPU processing without making any model request.

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 仅准备 MVS 输入，不执行运动恢复结构、光束法平差或稠密重建。
