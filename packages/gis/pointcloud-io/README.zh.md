---
description: "工作台组件 @deepseek-ai/dsh-gis-pointcloud-io 的部署与使用说明。"
kind: package-bundle
---

# GIS 点云 IO

[English](README.md) | 中文

## 概述

工作台组件 @deepseek-ai/dsh-gis-pointcloud-io 的部署与使用说明。

## 目录

- [用法](#usage)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

`pointcloud.io` 提供受控 LAS/LAZ 检查、格式转换、矩形裁切和固定网格切片。输入只能是 Session 工作区内的相对非符号链接路径，后端只使用固定 PDAL recipe，并在验证通过后发布新目录。输入后缀不是 `.las` 或 `.laz` 时，工具在启动 PDAL 前返回 `FORMAT_UNSUPPORTED`。

插件不接受任意 pipeline、shell 参数、URL、重投影、分类、滤波、去噪或表面生成；COPC 在独立构建和元数据保真审计完成前保持关闭。文件哈希、点数、范围、CRS、后端身份与限制写入收据。工程文件不变量通过不等于科学精度或业务适用性通过。

<a id="dev-note"></a>
## 开发备注

无。

## 工作流执行

PDAL 工作进程申请一个 CPU 线程。裁剪通过沙箱中的 GDAL 绑定检查边界是否使用数据内嵌的水平坐标参考系。发布文件前，适配器检查暂存清单是否与 PDAL 回读结果一致。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `pointcloud.io` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 可用性取决于当前配置及其工作区权限。
