# GIS runtime deployment

English | [中文](README.zh.md)

The Conda specifications and Pixi feature profiles declare local CPU environments for GIS workbench deployment. Conda and Pixi solvers must resolve these input specifications on the target platform. A separate lock is required before redistributing a resolved environment.

The OCI layers use a local Fedora 43 image and a build context containing an approved RPM dependency closure, a compatible Node executable and the pinned DSH runtime. Supply the local image with `--build-arg CORE_BASE=...` if it carries a different local tag. The core layer expects Python, GDAL Python bindings, PROJ data, Bubblewrap, GNU runtime tools, QGIS and GRASS. RS and 3D CPU layers add their local Python numerical dependencies. Mount an installed Profile home under `/dsh-home` and the authorized workspace at `/workspace`. Use `--network=none` for offline builds and smoke tests.

Windows deployments need Python 3.13+ with SQLite and the target architecture’s native Koffi and `node-addon-require-builtin` binaries. Keep the native dependencies in offline packages.

For a dedicated WSL Docker engine, build the optional [Windows adapter](docker/wsl/main.go) as `docker.exe` with Go 1.21+ and put it first on the launcher's private PATH. Place `docker.json` beside it, for example `{"Distribution":"GIS-Local","Drive":"D:","OutputMount":"/mnt/gis-data"}`. Keep the workspace and temporary files on that drive. The distribution's default user must have Docker access. Mount the same drive at `/mnt/d` for read-only inputs and at the configured DrvFS mount with metadata and write access for UID/GID 1000 for outputs. The adapter preserves read-only verification mounts. Docker Desktop and Podman use their own Windows CLIs.

Read execution coverage from the M4 report for the tested runtime. It records exact installed software and Profile results. OCI image contents require independent verification when the offline RPM closure and image are available.

The R01 SBOM generator records package metadata and checksums under `software`, separate algorithm and engine licenses under `engines`, and terms for samples under `publicSampleDatasets`. A null software license requires inspection of that package's license files. Check the exact dataset item before redistribution. The sample entries are references.

The Fedora 43 host checks cover CPython 3.14.5, Python GDAL bindings 3.11.5, PROJ and its database 9.6.2, QGIS 3.44.12, GRASS 8.4.1 and Bubblewrap 0.11.0. The OCI build requires the corresponding offline RPM set for its layers. The workbench release verifier records runtime and image checks independently.

## GPU release gate

The 3D GPU OCI specification layers an offline CUDA userspace RPM closure over the 3D CPU image. The Conda specification declares the corresponding CUDA userspace for a separately locked Linux x86-64 environment. Supply the host NVIDIA driver and device runtime through the container launcher. Both specs default to an empty `CUDA_VISIBLE_DEVICES` and require a separately admitted GPU worker, exact dependency hashes, and a tested isolated launcher before enabling a device.

On the RTX 4060 Laptop GPU with 8188 MiB, admit one isolated GPU worker at a time. Cap its budget at the lesser of 7680 MiB and current free VRAM minus 512 MiB. Enforce the bound at the allocator or backend before enabling a job and reject workers whose allocation cannot be bounded under that limit. Size tiles with overlap and scratch buffers included, and limit COLMAP/ODM image size and concurrency against observed peak allocation. Use FP16 only for compatible GeoAI inference after checking output against the FP32 CPU reference. Preserve reference precision for geometry and accumulation. A CUDA OOM must fail the call, reap the worker and descendants, clear private staging, and leave the final destination unmodified. Admission requires an actual OOM cleanup test and CPU/GPU accuracy comparison on the target device.

Step 13 records `gis-runtime-3d-gpu` and E4 GPU photogrammetry as `BLOCKED_BACKEND_ARTIFACT_ABSENT`. The host CUDA probe and CPU plugin boundary tests certify their respective paths. The GPU image, numerical comparison, allocator cap, and OOM path require the admitted backend artifacts and an RTX 4060 run.

Run `node scripts/gis-m6/verify-gpu-backends.mjs`, `node scripts/gis-m6/audit-platform-matrix.mjs`, and `node scripts/gis-m6/run-r05-benchmarks.mjs` after building the workspace. The runners save evidence in the sibling experiments directory. The R05 runner reads the admitted E2/E3 datasets, the offline PySheds and GeoRinex runtimes, the previous AB02 fixture, and the RTKLIB preflight refusal from the GPU verifier. Cloud acceptance for Earth Engine and OGC Processes is `DEFERRED_BY_USER`.
