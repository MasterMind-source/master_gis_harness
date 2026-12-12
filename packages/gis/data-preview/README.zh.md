---
description: "原生侧栏中经鉴权、有限界的只读 GIS 缩略图。"
kind: "package-reference"
---

# @deepseek-ai/dsh-gis-data-preview

[English](README.md) | 中文

## 概述

`gis-data-preview` 插件通过原生 Gateway 和 Session 文件侧栏显示 PNG、JPEG、GeoPackage 和 GeoTIFF 静态缩略图。它不增加模型 Tool 或执行引擎。

带有明确 CRS 且数据量受限的 GeoPackage 还支持只读地图平移、缩放、图层显隐、要素属性查询，以及与同 CRS 的一个工作区 GeoPackage 对比。

## 目录

- [Configuration](#configuration)
- [Implementation](#implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

## Configuration

通过 `dsh` 配置档覆盖层挂载 `@deepseek-ai/dsh-gis-data-preview`，依赖既有本地子进程、workspace-files 和 Typert 提供者。必填 `python` 为在隔离模式（`-I`）下可用 Pillow、NumPy 和 GDAL/OGR 的绝对 Python 路径；`workspaceRoot` 为包含允许 Session 工作区的绝对非符号链接目录。插件拒绝其他子进程提供者。Web 客户端模块由包清单发现，文件地址来自原生 Files 页签。

```yaml
- name: '@deepseek-ai/dsh-gis-data-preview'
  config:
    python: /absolute/path/to/python3
    workspaceRoot: /absolute/permitted/workspace
```

使用既有 `pnpm dsh web --patch /absolute/overlay.yml` 启动器和拥有上述提供者的配置档。Python 原生库由部署方安装；本包不安装或选择其他 GIS 后端。

## Implementation

`gisDataPreview.preview` 使用经鉴权的 `workspaceFileScope` 查找，不接受客户端自定根目录。读取同时受部署和 Session 根目录约束。所有路径组件均不可为符号链接，打开的描述符通过 Linux `/proc/self/fd` 核实。限界内存读取后生成独立、权限为 0600 的私有临时快照；成功、拒绝、取消及渲染失败后均移除快照。存在 GeoPackage 事务附属文件时拒绝读取。

静态缩略图的输入上限为 16 MiB，图片上限为 1600 万像素，GeoTIFF 仅支持 GTiff 驱动和 1–32 个波段，GeoPackage 上限为 8 层、2000 要素、40000 顶点。多层数据须有已知且一致的 CRS。渲染限时 10 秒，标准输出上限 1 MiB，标准错误上限 8 KiB，输出 PNG 上限 512 KiB，缩略图不超过 960 × 640。每个服务同时只允许一个请求。页签导航取消过时请求并抑制迟到结果。

界面展示实际字节哈希和 Session 身份。仅当持久化的成功 Tool 调用/结果配对匹配 Session、调用、工具、绝对路径和当前哈希时，才展示调用身份及已记录 QC。记录缺失、过大、失败或不匹配均保持未核实。QC 仅展示原记录，不由预览重新计算或背书。

数据集视图以流式方式读取私有快照，GeoJSON 上限为 32 MiB，GeoPackage、FlatGeobuf 和 GeoTIFF 上限为 256 MiB。最多列出 64 层，并显示当前层的坐标系与可得要素总数。地图在下一次请求加载期间保留最近完成的采样及其范围。属性独立于地图范围，按整层源顺序每页读取 25 条，最多显示 24 个字段，末页偏移上限为 20,000。GeoTIFF 支持切换波段，按所选波段显示最近邻灰度采样范围。切换图层、范围、页码或波段时取消前一次请求。

## Model Experience

### Read-only preview

#### What the model sees

无。预览不注册 `Tool`、提示词或 Session 事件，不将缩略图发送给模型。

#### Token effect

无。预览不修改模型请求。

#### KV Cache effect

无。预览不修改模型请求前缀。

## Known Limitations and Deferred Work

- 缩略图用于探索性查看，不构成科学验证。几何按原坐标系绘制，不进行重投影或宣称对齐。栅格对首波段实数作最近邻采样，排除非有限值、NoData 与 GDAL 掩码无效值。采样有限有效值范围映射为灰度，无效像素透明，常量有效值显示中灰。DTO 和界面报告波段数、CRS、分辨率、NoData、掩码类型、采样范围及 EXPLORATORY_ONLY 状态。该范围不是全数据集统计，缩略图不是真彩色或已认证分类图。不支持或过大的数据会被拒绝。来源匹配识别归档中的矢量缓冲、重投影、裁剪和空间相交计数结果格式；其他格式保持未核实。

- 描述符检查依赖 Linux `/proc`，Windows 尚未验证。解码隔离、私有快照和限时可限制暴露，但不是针对恶意原生解码漏洞的操作系统沙箱。超过 4 MiB 或 10000 事件的 Session 日志不提供来源身份。交互地图使用源坐标并支持读取当前视域。底图、导出、编辑和分析不在插件范围内。

<a id="dev-note"></a>
### 开发备注

使用 `node_modules/.bin/tsx scripts/generate-typert.ts` 生成描述符，以 `tsc -b` 编译包的两个编译面项目，并运行包 `tsdown` 配置。定向 Python 测试生成真实 Pillow/GDAL 数据并调用 TypeScript 检查；使用部署 Python 执行 `-m pytest packages/gis/data-preview/tests/test_preview.py`。原生提供者检查覆盖进程完成、取消、限时和输出丢失。浏览器验证基于已构建 Host/Web 产物及既有 `apps/web/tests/scaffold.ts`。
