---
description: "工作台组件 @deepseek-ai/dsh-gis-3d-web 的部署与使用说明。"
kind: package-bundle
---

# 离线 3D 查看器

[English](README.md) | 中文

## 概述

工作台组件 @deepseek-ai/dsh-gis-3d-web 的部署与使用说明。

## 目录

- [用法](#usage)
- [部署和调用](#deploy-and-invoke)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

`gis-3d-web@0.1.0` 注册 `three_d.web.prepare_viewer`。它将已获批准的静态 GLB 打包为独立的 WebGL2 HTML 文件。在浏览器中可旋转、缩放或重置视图，拾取模型表面并下载拾取事件。该插件无需其他 GIS 插件包、工具或服务。

<a id="deploy-and-invoke"></a>
## 部署和调用

使用 DSH 0.2.2-rc.1 的原生 Session、工具、沙箱策略和本地子进程服务。测试宿主使用 Fedora x86-64、CPython 3.14、Bubblewrap 和 GNU coreutils。浏览器运行时内嵌 Three.js r180 及其 MIT 许可声明。生成的 HTML 可直接从磁盘打开。

在插件配置中使用可选字段 `bwrapPath`、`pythonPath` 和 `mvPath` 指定规范化的可执行文件绝对路径。未配置 Bubblewrap 路径时，依次读取 `GIS_3D_WEB_BWRAP` 和 `GIS_BWRAP_BIN`。未配置 Python 路径时，依次读取 `GIS_3D_WEB_PYTHON` 和 `GIS_BACKEND_PYTHON`。默认路径分别为 `/usr/bin/bwrap`、`/usr/bin/python3` 和 `/usr/bin/mv`。Python 在沙箱中使用只读 `/usr` 下的库。覆盖值不可用时，工具注册失败。

将 `workspaceRoot` 设为规范绝对路径，并在 `inputs` 中配置审批信息。每项审批包含本地 `assets/*.glb` 路径、小写 `sha256`、稳定的 `objectId`、格式为 `LOCAL:name` 的 `frameId`、三个以米为单位的局部 `originM` 坐标，以及 `source`、`sourceVersion`、`terms`、`attribution` 和 `allowPreviewCopy`。需要可写的 Session 和已有的 `runs/` 目录。将模型嵌入输出文档需要明确的复制许可。

```json
{"schema_version":"1","model_ref":"assets/structure.glb","model_sha256":"<64 lowercase hex digits>","output_dir":"runs/structure-viewer"}
```

在支持 WebGL2 的浏览器中打开 `viewer.html`。拖动以旋转，滚动以缩放，也可使用相机按钮。点击模型表面并选择 **Download pick event**。事件包含源文件 SHA-256、模型 ID、DSH 调用和 Session，以及声明的无地理参考、Z 轴向上、以米为单位的坐标系中的命中点。按模型收据设置 `inputs[].upAxis`。标准 glTF 默认使用 `Y`。对 `three_d.convert_surface` 产物指定 `Z`，查看器会将东、北、高坐标旋转到 Y 轴向上的渲染坐标系。导出时，查看器将拾取点旋转到 Z 轴向上坐标系，再加上审批指定的局部原点。单个 HTML 文件可连同其中原样嵌入的模型一起移动。

该 Profile 支持一个静态网格，输入上限为 4 MiB、100,000 个顶点和 100,000 个三角形。源文件使用内嵌二进制缓冲区，且无远程引用。读取 `summary.json` 和 `receipt.json` 可核验生成的包。取消准备会等待工作进程退出。若取消生效前已完成发布，`OUTPUT_COMMITTED` 会指向回执。

摘要报告应用 GLB 节点变换、上轴转换和经批准的局部原点后的解码范围。准备阶段核对生成的 HTML 中嵌入的完整 JSON。WebGL2 执行需在浏览器中验证。

工具返回 `evidence`，并将其 `gis.receipt.v2` 字段写入 `receipt.json`。每条核验事实均关联主产物的 SHA-256。工作进程通过资源 broker 申请一个 CPU 线程。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 离线 WebGL 查看器

#### 模型看到的内容

`three_d.web.prepare_viewer` 返回获批准的对象 ID、局部坐标系、几何计数和离线查看器及回执的引用。浏览器交互保留在查看器和下载的事件文件中。

#### Token 影响

响应中的元数据有大小上限。内嵌 GLB 和渲染像素保留在产物内。

#### KV Cache 影响

启用 Bundle 会添加一条工具声明。每次准备调用会向 Session 历史追加一条有大小上限的摘要。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 此版本支持局部坐标系中的单个无纹理静态独立 GLB。此 Profile 的范围之外包括地形、3D Tiles 流式加载、地理坐标转换、模型编辑、纹理和压缩扩展、测量精度和外部事件传送。
