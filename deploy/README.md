# GIS runtime deployment

English | [中文](README.zh.md)

The Conda specifications and Pixi feature profiles declare local CPU environments for GIS workbench deployment. Resolve dependencies on the target platform and lock the solved environment separately before redistribution.

## Linux and OCI images

The OCI specifications build layered images on a pinned Fedora base with an approved offline RPM dependency set, a compatible Node.js runtime and the pinned DSH packages. Pass `--build-arg CORE_BASE=...` if your local base image uses a custom tag.

- **CPU runtime**: Python, GDAL Python bindings, PROJ data, Bubblewrap, GNU runtime utilities, QGIS, GRASS, PDAL, PySheds, WhiteboxTools, Orfeo ToolBox, SFCGAL, isolated statistical/time-cube Python environments and local PostgreSQL/PostGIS support.
- **SAGA runtime**: Dedicated Debian-slim image carrying SAGA GIS to keep ABI boundaries clean.
- **GPU runtime**: Layers an offline CUDA userspace, PyTorch, Ultralytics, safetensors and ONNX Runtime for approved GeoAI training and independent CPU evaluation.

Mount the installed profile home under `/dsh-home` and the authorized workspace at `/workspace`. Use `--network=none` for offline builds and smoke tests.

## Windows OCI setup

Windows deployments require host Python 3.13+ with SQLite, and offline distributions must carry target-architecture native binaries for Koffi and `node-addon-require-builtin`.

When using a dedicated WSL Docker engine, build the optional [Windows adapter](docker/wsl/main.go) with Go 1.21+ as `docker.exe` and place it first on the launcher's private `PATH`. Put `docker.json` alongside it, for example `{"Distribution":"GIS-Local","Drive":"D:","OutputMount":"/mnt/gis-data"}`. Keep workspaces and temporary directories on that drive, ensure the default distribution user can access Docker, mount the drive at `/mnt/d` for read-only inputs and enable metadata with UID/GID 1000 write access on the DrvFS output mount. The adapter preserves read-only flags during readback verification. Docker Desktop and Podman use their own Windows CLIs.

## Software bill of materials

The SBOM schema (`deploy/sbom.schema.json`) records package metadata and checksums under `software`, separate algorithm and engine licenses under `engines`, and reference dataset terms under `publicSampleDatasets`. Inspect upstream license files whenever a package license field is null, and verify dataset terms independently before redistribution.

## GPU isolation and budget guardrails

GPU runtime specifications default to an empty `CUDA_VISIBLE_DEVICES`. Admit only one isolated GPU worker at a time on an 8 GiB-class GPU (such as RTX 4060 Laptop). Cap its soft memory budget at the lesser of 7,680 MiB and current free VRAM minus 512 MiB, and pair allocator limits with external NVML monitoring and cgroup RAM/swap limits.

- Size tiles with overlap and scratch buffers included, and bound photogrammetry image resolution and concurrency to observed peak allocation.
- Keep FP32 by default for geometry, accumulation and reference training; enable FP16/AMP only with explicit approval and CPU FP32 numerical comparison.
- On CUDA OOM or budget overshoot, terminate the worker process tree immediately without waiting for checkpoints, verify CUDA context teardown before releasing the lease, clear private staging and leave final destinations untouched.
- Cloud backends (Earth Engine and OGC Processes) are deferred and disabled by default.
