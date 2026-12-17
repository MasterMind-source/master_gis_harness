---
description: "三维测绘工作台配置。"
kind: "package-reference"
---

# 三维测绘工作台

[English](README.md) | 中文

在工作区运行 `dsh --profile gis-3d-survey --no-open`。设置 `GIS_WORKSPACE_ROOT` 可选择其他部署根目录。

在 CPU 上转换获批的静态网格。将 GIS_3D_DATASETS 和 GIS_3D_FRAMES 设为部署批准的 JSON 表。将 `GIS_3D_WEB_INPUTS` 设为获批 GLB 输入的 JSON 表，以启用网页查看器导出。

[组合清单](bundle.json)列出所选能力和技能。输入 `/skill-gis-environment-diagnosis` 可诊断环境。
