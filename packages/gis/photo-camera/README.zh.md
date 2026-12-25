---
description: "使用 ExifTool 读取 JPEG 中的相机元数据。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-photo-camera

[English](README.md) | 中文

## 概述

使用 ExifTool 读取 JPEG 中的相机元数据。

## 目录

- [用法](#usage)
- [交互说明](#interaction-details)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

以下保留英文技术说明中的参数、示例和核验条件，便于与原始实现逐项核对。

This optional package owns `photo.camera.inspect`. It reads approved Session JPEGs through ExifTool and reports image dimensions, observed camera and capture metadata, byte count and SHA-256. A missing calibration or datum stays unknown.

Enable the bundled Cordis patch with canonical deployment paths for Python, Bubblewrap, ExifTool and a Session workspace. Pin the ExifTool version and binary SHA-256. The worker uses a private scratch directory, a read-only mount view and an isolated network namespace. The initial limit is 25 images and 16 MiB total. Processing uses one managed call at a time.

<a id="interaction-details"></a>
## 交互说明

The tool takes Session-relative JPEG paths and distinct image IDs. A successful result returns bounded structured metadata and a source receipt. Unsafe paths and unavailable or mismatched runtimes return native errors. Omit `detail` or set it to `full` for the full metadata result. Select `intake` for a smaller model-visible result with camera, dimensions, signed EXIF latitude and longitude in decimal degrees, datum, source path, byte count and SHA-256. Missing observations remain `null`. Treat the coordinates as observations and use the source digest to verify the selected image revision. Both modes include the ExifTool identity and call receipt.

两种模式都要求 ExifTool 给出的尺寸与 JPEG 帧一致。带符号的坐标需要有效的半球标记。毫米焦距仍为 EXIF 观测值。`evidence` 将核验的影像数绑定到读回的元数据和源文件摘要。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `photo.camera.inspect` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 工具读取 JPEG EXIF 观测信息。MakerNotes、标定和控制数据导入、其他格式、已测 Linux 环境之外的部署兼容性及科学适用性尚未验证。工具不做影像平差。
