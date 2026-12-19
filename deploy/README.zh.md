# GIS 运行环境部署

[English](README.md) | 中文

Conda 规格和 Pixi 功能配置声明本地 CPU 环境。请在目标平台上求解依赖，分发前单独锁定解析结果。

## Linux 与 OCI 镜像

OCI 规格基于固定版本的 Fedora 底座构建分层镜像，包含经批准的离线 RPM 依赖集、兼容的 Node.js 运行时和固定版本的 DSH 包。如本地基础镜像使用自定义标签，可通过 `--build-arg CORE_BASE=...` 指定。

- **通用 CPU 运行时**：Python、GDAL Python 绑定、PROJ 数据、Bubblewrap、GNU 运行工具、QGIS、GRASS、PDAL、PySheds、WhiteboxTools、Orfeo ToolBox、SFCGAL、独立隔离的统计与时空立方体 Python 环境，以及本地 PostgreSQL/PostGIS 支持。
- **SAGA 运行时**：独立的 Debian-slim 工具镜像，承载 SAGA GIS 以保持 ABI 边界干净。
- **GPU 运行时**：叠加离线 CUDA 用户态、PyTorch、Ultralytics、safetensors 与 ONNX Runtime，用于获准的 GeoAI 训练与独立 CPU 评测。

将已安装的配置主目录挂载至 `/dsh-home`，授权工作区挂载至 `/workspace`。离线构建与冒烟测试使用 `--network=none`。

## Windows OCI 配置

Windows 部署需要带 SQLite 的宿主 Python 3.13+，离线分发包须包含目标架构的 Koffi 和 `node-addon-require-builtin` 原生二进制文件。

如使用专用 WSL Docker 引擎，用 Go 1.21+ 将可选的 [Windows 适配器](docker/wsl/main.go)构建为 `docker.exe`，放在启动器专用 `PATH` 的首位，并在同目录放置 `docker.json`（例如 `{"Distribution":"GIS-Local","Drive":"D:","OutputMount":"/mnt/gis-data"}`）。工作区与临时目录须位于该盘，发行版默认用户须具备 Docker 访问权限；将同一盘挂载到 `/mnt/d` 供只读输入使用，并在配置的 DrvFS 输出挂载点启用元数据和 UID/GID 1000 写权限。适配器在回读验证时保留只读标记。Docker Desktop 和 Podman 使用各自的 Windows CLI。

## 软件物料清单

SBOM 规范（`deploy/sbom.schema.json`）在 `software` 记录软件包元数据与校验和，在 `engines` 区分算法与引擎许可，在 `publicSampleDatasets` 记录公开样例条款。许可字段为空时须人工核查包内许可证，分发前请独立核对具体数据项条款。

## GPU 隔离与显存护栏

GPU 运行时规格默认清空 `CUDA_VISIBLE_DEVICES`。在 8 GiB 级显卡（如 RTX 4060 Laptop）上同时仅准入一个隔离 GPU 工作进程。软显存上限取 7,680 MiB 与当前可用显存减 512 MiB 的较小值，并将分配器限额与外部 NVML 监测及 cgroup 内存/交换硬限配合使用。

- 切片预算须包含重叠区与临时缓冲，并按实测峰值限制摄影测量影像尺寸与并发度。
- 几何计算、累加与参考训练默认保持 FP32；仅在明确获准并与 FP32 CPU 参考结果完成数值对照后启用 FP16/AMP。
- 发生 CUDA 显存耗尽或超限时，立即终止整个工作进程树（不等待写检查点），核验 CUDA 上下文归零后再释放租约，清空私有暂存区并保持最终目标目录不变。
- 云端后端（Earth Engine 与 OGC Processes）当前默认暂缓并禁用。
