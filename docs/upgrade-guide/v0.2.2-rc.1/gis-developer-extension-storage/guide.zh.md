---
kind: upgrade-guide
description: "GIS 开发包现在要求匹配的已签名运行时和支持 POSIX 权限的密钥存储。"
---

# GIS 开发包启动

[English](guide.md) | 中文

## 变更

旧启动器可在缺少实例签名存储的情况下启动已授权的 GIS 开发包。现在要求已签名运行时的编译器能接收实例扩展设置，且宿主文件系统能验证 POSIX 所有权和权限。原生 Windows 无法满足密钥保管检查。

## 迁移

1. 按[发行步骤](../../../../scripts/gis-pack/README.zh.md)使用 `--include-dev` 暂存匹配的运行时，再签名并安装。将启动器 `policy.json` 中的 `directory` 设为 `install` 返回的路径。
2. 在 POSIX 宿主上使用 `--authorize-geoai-dev` 或 IPC 字段 `authorizeGeoaiDev: true` 启动开发包。确认启动成功，并检查实例下的私有 `dev-extensions` 目录。存储要求见[宿主策略](../../../../packages/gis/launcher-core/README.zh.md#host-policy)。
