---
kind: upgrade-guide
description: GIS 启动器需要包含独立 QGIS 包和专业制图包的新签名均衡发行集。
---

# 更换已签名的 GIS 整合包

[English](guide.md) | 中文

## 变更

启动器依据所配置仓库的包声明验证完整均衡发行集。发行集包含 `gis-pack-qgis` 和 `gis-pack-cartography-pro`，QGIS Processing 归 QGIS 包所有。已保存的 `gis-pack-cartography` 选项会解析为专业制图套件。

## 迁移

1. 使用[打包工具](../../../../scripts/gis-pack/README.zh.md)构建并签署新的均衡发行集，或获取与更新后仓库匹配的完整签名发行集。
2. 停止启动器，在 `policy.json` 中把 `checkout` 和 `directory` 更新为相互匹配的仓库和均衡发行集路径。`publicKey` 继续使用独立信任的 Ed25519 公钥。
3. 选中已有实例并运行 `verify`。需要 QGIS Studio 或 Processing 的实例应选择 `gis-pack-qgis`。使用 Processing 前配置已批准的后端。
