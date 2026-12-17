# GIS 业务回归

[English](README.md) | 中文

在已构建的 Harness 检出目录上运行纽约地铁出入口洪泛区筛查，以及 Raleigh 地形、水文、制图和 ZIP 交付流程。运行器使用 Bubblewrap，文件系统设为只读，运行目录可写，网络命名空间隔离。

## 前置条件

使用带 Bubblewrap 的 Linux、Node.js 24.9 或更高版本、npm、jq，以及配有中文字体的 Fontconfig。参考部署使用系统 Python、GDAL 3.11.5、QGIS 3.44.12-Solothurn、NumPy、Matplotlib、Pillow 和 GRASS 8.4.1。安装目标检出目录的工作区依赖，并构建待测版本的产物。每次运行都会离线打包已构建的 GIS 插件、GIS 工作台策略和 Raleigh 的作业控制器。其余工作区对等依赖从宿主检出目录的源码解析。

## 准备数据并运行

按[数据集清单](datasets.manifest.json)将五份指定快照放入外部数据目录。保留 `nyc/` 和 `raleigh/` 前缀。清单载有官方查询 URL 和 PFIRM 拼接细节。如果上游查询返回的内容已变，请使用先前保存的固定快照。运行器会在准备测试输入前验证字节数和 SHA-256。

在目标检出目录下运行，输出指向仓库外的新目录。

```sh
scripts/gis-regression/run-all.sh --host "$PWD" \
  --data-dir "$GIS_REGRESSION_DATA_DIR" \
  --output-dir "$GIS_REGRESSION_OUTPUT_DIR"
```

宿主默认使用脚本所在的检出目录。数据和输出参数默认使用示例中对应的环境变量。`run-nyc-flood.sh` 仅运行纽约用例。`run-raleigh-workbench.sh` 先生成新的纽约预览，再运行 Raleigh 用例。

使用 PySheds 时，可通过 `--flow-python /path/to/venv/bin/python3` 或 `GIS_FLOW_PYTHON` 指定装有 PySheds 0.5 和 GDAL 的解释器。否则，运行器用固定版本的已解包 uv wheel 创建隔离虚拟环境。通过 `GIS_UV_WHEEL_CACHE` 可覆盖缓存路径，默认使用 `XDG_CACHE_HOME` 或 `$HOME/.cache` 下的 `uv/wheels-v6/pypi`。

## 查看验收证据

输出包含宿主提交、命令清单、数据集校验、npm 包哈希、工具回执和产物。查阅 `nyc/evidence/business-readback.json`、`nyc/evidence/web-layer-derivation.json` 和 `raleigh/independent-qc.json` 获取独立验证结果。Raleigh 需要两个 PySheds 工具，并保留地理坐标系和整幅 DEM 流向计算的预期拒绝证据。
