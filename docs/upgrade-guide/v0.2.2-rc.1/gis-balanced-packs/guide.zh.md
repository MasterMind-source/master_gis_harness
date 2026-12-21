---
kind: upgrade-guide
description: GIS 启动器需要包含独立 QGIS 包和专业制图包的新签名均衡发行集。
---

# 更换已签名的 GIS 整合包

[English](guide.md) | 中文

## 变更

启动器使用独立构建的发行公钥验证整个运行时和均衡包。桌面端会拒绝未封存的目录。开发包须显式选择。QGIS Processing 归 `gis-pack-qgis` 所有，`gis-pack-cartography` 仍解析为 `gis-pack-cartography-pro`。

## 迁移

1. 使用[打包工具](../../../../scripts/gis-pack/README.zh.md)构建、暂存、签名、核验并安装发行集。需要开发包时给 `stage` 加上 `--include-dev`。
2. 用 `release-build` 输出的摘要设置编译变量 `GIS_LAUNCHER_BUILD_SHA256`，重新构建桌面程序。将 `GIS_LAUNCHER_TRUSTED_DIR` 指向匹配的只读启动器。
3. 停止启动器，移除 `policy.json` 中的 `checkout`、`publicKey` 和 `trustDomain`，将 `directory` 设为 `install` 返回的绝对路径。
4. 已有扩展日志须先与独立保存的最新检查点核对。将核实后的 `.floor` 存入日志父目录下独立保护的 `.gis-revocation-pins`，文件名为日志文件名 UTF-8 字节的 SHA-256 小写十六进制摘要。目录权限为 `0700`，文件权限为 `0600`。无法核对时保持停用。
5. 选中已有实例并运行 `verify`。需要 QGIS Studio 或 Processing 的实例应选择 `gis-pack-qgis`。使用 Processing 前配置已批准的后端。
