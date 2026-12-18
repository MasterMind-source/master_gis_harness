---
kind: upgrade-guide
description: 五个 GIS 适配器要求使用沙箱内的运行时路径，并在宿主提供 Python。
---

# 配置 GIS 沙箱

[English](guide.md) | 中文

## 变更

坐标、矢量几何、光谱、QGIS Processing 和 PDAL 适配器使用[共享执行器](../../../../packages/gis/sandbox-runner/README.zh.md)。工作进程无法访问计算环境外的 Python 或 QGIS 安装。宿主须提供支持 SQLite 的 Python。

## 迁移

1. 在宿主提供 Python 3.13 或更高版本。系统解释器不符合要求时，将 `GIS_HOST_PYTHON` 设为解释器绝对路径。
2. 在 Linux 设置 `GIS_SANDBOX_MODE=L1_BWRAP`，或选用 `L1_OCI` 并预置本地镜像 `gis-oci-cpu`。默认容器引擎为 Docker，若使用 Podman，设置 `GIS_OCI_ENGINE=podman`。
3. 在配置文件 `cordis.patch.yml` 中保留宿主的 `workspaceRoot`。按适配器需要，将 `python` 设为 `/usr/bin/python3`、`projDatabase` 设为 `/usr/share/proj/proj.db`、`executable` 设为 `/usr/bin/qgis_process`，移除可选的 `bubblewrap` 覆盖项，并按所选环境固定程序和库的摘要。
4. 用获准样例写入新目标，核对文件哈希与回执，再重复调用并确认原目标保持不变。
