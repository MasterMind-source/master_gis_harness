# GIS 运行环境部署

[English](README.md) | 中文

Conda 规格和 Pixi 功能配置声明本地 CPU 环境。请在目标平台上求解依赖，分发前单独锁定解析结果。

OCI 构建使用本地 Fedora 43 镜像、经批准的完整 RPM 依赖、兼容的 Node 可执行文件和固定版本的 DSH。用 `--build-arg CORE_BASE=...` 指定其他本地标签。核心层需要 Python、GDAL Python 绑定、PROJ 数据、Bubblewrap、GNU 运行工具、QGIS 和 GRASS。遥感与三维 CPU 层另需 Python 数值计算库。将已安装的配置主目录挂载至 `/dsh-home`，授权工作区挂载至 `/workspace`。离线构建和冒烟测试使用 `--network=none`。

Windows 部署需要带 SQLite 的 Python 3.13+，离线包须包含目标架构的 Koffi 和 `node-addon-require-builtin` 原生二进制文件。

如使用专用 WSL Docker 引擎，用 Go 1.21+ 将可选的 [Windows 适配器](docker/wsl/main.go)构建为 `docker.exe`，放在启动器专用 PATH 的首位。同目录放置 `docker.json`，例如 `{"Distribution":"GIS-Local","Drive":"D:","OutputMount":"/mnt/gis-data"}`。工作区和临时文件须在该盘，发行版默认用户须有 Docker 访问权限。将同一盘挂载到 `/mnt/d` 供只读输入使用，并在配置的 DrvFS 输出挂载点启用元数据和 UID/GID 1000 写权限。适配器保留回读验证时的只读标记。Docker Desktop 和 Podman 使用各自的 Windows CLI。

M4 报告记录已测试的运行环境、软件版本和各配置的结果。取得离线 RPM 包和镜像后须独立核验 OCI 内容。

R01 软件物料清单在 `software` 记录包信息和校验和，在 `engines` 区分算法与引擎许可，在 `publicSampleDatasets` 记录样例条款。许可为空时检查包内许可证。样例条目仅供参考，分发前请核对具体数据项。

Fedora 43 主机检查覆盖 CPython 3.14.5、GDAL Python 绑定 3.11.5、PROJ 及数据库 9.6.2、QGIS 3.44.12、GRASS 8.4.1 和 Bubblewrap 0.11.0。OCI 各层须提供对应离线 RPM 集。发布检查分别记录运行环境与镜像结果。

## GPU 发布检查

三维 GPU 镜像在三维 CPU 镜像上叠加离线 CUDA 用户态 RPM。Linux x86-64 的 Conda 环境另行锁定。容器启动器提供主机驱动和设备运行时。两种配置默认清空 `CUDA_VISIBLE_DEVICES`。启用设备前须核准隔离进程、核对依赖哈希并测试启动器。

在 8188 MiB 的 RTX 4060 Laptop GPU 上同时仅准入一个隔离进程。显存上限取 7680 MiB 与当前可用量减 512 MiB 的较小值。分配器或后端须能强制执行上限，否则拒绝作业。瓦片预算含重叠和临时缓冲，按实测峰值限制 COLMAP/ODM 图片大小和并发。仅当 GeoAI 推理兼容并已对照 FP32 CPU 结果时才使用 FP16。几何计算和累加保留参考精度。显存耗尽必须使调用失败、回收进程及其后代、清空私有暂存区并保持目标不变。准入前须在目标设备验证显存耗尽清理和 CPU/GPU 精度。

步骤 13 将 `gis-runtime-3d-gpu` 和 E4 GPU 摄影测量标为 `BLOCKED_BACKEND_ARTIFACT_ABSENT`。主机 CUDA 探针和 CPU 插件测试各自覆盖对应路径。镜像、数值比较、分配上限和显存耗尽路径仍需核准的后端产物和 RTX 4060 实测。

构建工作区后运行 `node scripts/gis-m6/verify-gpu-backends.mjs`、`node scripts/gis-m6/audit-platform-matrix.mjs` 和 `node scripts/gis-m6/run-r05-benchmarks.mjs`。证据保存在相邻实验目录。R05 使用已准入的 E2/E3 数据集、离线 PySheds 和 GeoRinex、原 AB02 样本和 GPU 验证器的 RTKLIB 预检拒绝记录。Earth Engine 和 OGC Processes 云端验收为 `DEFERRED_BY_USER`。
