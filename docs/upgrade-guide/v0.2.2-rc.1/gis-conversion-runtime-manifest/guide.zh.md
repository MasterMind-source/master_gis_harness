---
kind: upgrade-guide
description: GIS 转换要求按当前工作进程的运行时设置生成清单。
---

# 重新生成 GIS 转换运行清单

[English](guide.md) | 中文

## 变更

GIS 转换依据 `runtimeManifest` 核验驱动注册表和已加载的库。使用其他驱动注册表或 FlexiBLAS 后端测得的清单会被拒绝，错误码为 `VERSION_UNSUPPORTED`。

## 迁移

1. 使用配置的 Python 解释器以 `-I -B` 运行新版包的 `lib/runtime.py --output`，指定新的清单绝对路径。[GIS 转换](../../../../packages/gis/io-convert/README.zh.md)
2. 对新路径运行 `lib/runtime.py --verify`。将 GIS 转换配置中的 `runtimeManifest` 设为该路径。
3. 将完整的 Shapefile 转换到新目标，检查回执中记录的 GeoPackage 文件。
