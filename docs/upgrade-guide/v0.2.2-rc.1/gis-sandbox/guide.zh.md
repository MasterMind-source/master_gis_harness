---
kind: upgrade-guide
description: 五个 GIS 适配器要求使用沙箱内的运行时路径，并在宿主提供 Python。
---

# 配置 GIS 沙箱

[English](guide.md) | 中文

## 变更

坐标、矢量几何、光谱、QGIS Processing 和 PDAL 适配器使用[共享执行器](../../../../packages/gis/sandbox-runner/README.zh.md)。工作进程无法访问计算环境外的 Python 或 QGIS 安装。宿主须提供支持 SQLite 的 Python。

此前，OCI 执行器直接使用 POSIX 宿主的 UID 和 GID，允许将值为 0 的 ID 传给容器。现在，执行器拒绝这类启动并返回 `OCI_NON_ROOT_REQUIRED`。

矢量几何工作进程使用共享沙箱诊断码。无效参数返回 `INVALID_INPUT`，对地理坐标数据执行平面操作返回 `CRS_GEOGRAPHIC_UNSUPPORTED`，独立读回校验不一致返回 `QC_FAILED`。

## 迁移

1. 在宿主提供 Python 3.13 或更高版本。系统解释器不符合要求时，将 `GIS_HOST_PYTHON` 设为解释器绝对路径。
2. 在 Linux 设置 `GIS_SANDBOX_MODE=L1_BWRAP`，或选用 `L1_OCI` 并预置本地镜像 `gis-oci-cpu`。默认容器引擎为 Docker，若使用 Podman，设置 `GIS_OCI_ENGINE=podman`。
3. 在配置文件 `cordis.patch.yml` 中保留宿主的 `workspaceRoot`。按适配器需要，将 `python` 设为 `/usr/bin/python3`、`projDatabase` 设为 `/usr/share/proj/proj.db`、`executable` 设为 `/usr/bin/qgis_process`，移除可选的 `bubblewrap` 覆盖项，并按所选环境固定程序和库的摘要。
4. 在 POSIX 宿主上使用 OCI 时，以 `id -u` 和 `id -g` 均返回非零值的账户启动 GIS 宿主。为该账户授予已配置工作区和容器引擎的访问权限。
5. 用获准样例写入新目标，核对文件哈希与回执，再重复调用并确认原目标保持不变。
6. 如果客户端处理矢量几何错误，请读取 `error.info.code` 中的沙箱诊断码。传入无效的缓冲分段数，确认返回 `INVALID_INPUT`。
