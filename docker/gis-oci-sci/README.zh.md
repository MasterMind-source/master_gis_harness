# 科学计算镜像

[English](README.md) | 中文

在仓库根目录运行 `python3 -IB docker/build.py gis-oci-sci OUTPUT_DIRECTORY`。构建使用固定版本的 Linux x86_64 Python 3.12 基础镜像，通过网络安装带哈希校验的 wheel 包和固定版本的 Debian 运行库。构建串行执行，构建容器限用 1 个 CPU 和 3 GiB 内存，禁用交换空间。

`requirements.in` 列出直接依赖。`requirements.lock` 还锁定传递依赖的版本和选定 wheel 包的 SHA-256。更新锁定文件时，在固定版本的基础镜像中运行 `pip install --dry-run --ignore-installed --only-binary=:all: --report resolution.json -r requirements.in`，使用每个选定 wheel 包的 `archive_info.hashes.sha256`。`xgboost-cpu` 提供支持 CPU 的 `xgboost` 模块。

构建 `gis-oci-sci:v9` 后，脚本以 UID/GID 1000 运行快速检查，禁用网络，挂载只读根文件系统，并提供可写、禁止执行的 `/tmp`。Matplotlib 使用 Agg 后端并将缓存写入 `/tmp`。Droid Sans Fallback 为中文图表标签提供字形。构建报告 `OUTPUT_DIRECTORY/gis-oci-sci.json` 记录镜像 ID、大小和在容器内读取的已安装版本。

```sh
docker run --rm --network none --read-only --tmpfs /tmp:rw,noexec,nosuid,size=128m \
  gis-oci-sci:v9 python3 -c "$(cat docker/gis-oci-sci/smoke.py)"
```
