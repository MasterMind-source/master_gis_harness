# GIS 环境诊断

[English](README.md) | 中文

## 摘要

使用 GIS 环境诊断工具检查 Linux 宿主是否满足 GIS Profile 的最低依赖。工具使用 Node 内置模块，对部署配置选定的可执行文件运行只读探测。QGIS、GRASS 和 PySheds 的版本探测在 Bubblewrap 中使用宿主只读挂载和临时文件系统。

## 目录

- [运行诊断](#run-diagnostics)
- [路径解析](#path-resolution)

<a id="run-diagnostics"></a>

## 运行诊断

在仓库根目录运行下列任一命令。使用 [env-spec.json](env-spec.json) 中的 Profile 名称可以缩小报告范围。

```sh
node scripts/gis-doctor/cli.mjs --profile all --json
node scripts/gis-doctor/cli.mjs --profile all --human
```

JSON 报告使用 schema 版本 1。所有必需检查均返回 `ok` 时，Profile 为就绪状态。可选检查失败返回 `warn`。前置条件不可用时，检查返回 `skip`。所选 Profile 全部就绪时 CLI 返回 0，必需能力不可用时返回 1，参数或输入无效时返回 2。

<a id="path-resolution"></a>

## 路径解析

[环境规范](env-spec.json)记录 Profile 要求、版本范围和按顺序尝试的绝对路径。使用 `--env-spec <path>` 指定其他规范。通过 `--config <json>` 传入 JSON 文件或内联 JSON 对象来提供部署配置。例如，将 `profiles.gis-3d-survey.plugins.gis-3d-web.pythonPath` 设为该插件 Cordis 配置中的 Python 可执行文件。探测依次检查 Profile 配置、顶层配置和规范中的环境变量。所有覆盖值都使用规范化的绝对路径。显式覆盖值无效时，修正后再试。

QGIS 接受可执行文件路径或安装前缀。使用前缀时先解析 `bin/qgis_process`，文件不存在时再解析 `bin/qgis`。Schema Clean 的 PROJ 数据库覆盖值指定证据中计算哈希的文件。GDAL 探测会报告 OSR 实际使用的搜索路径。JSON 报告记录文件的选定路径、配置来源、规范路径和 SHA-256。

从 [index.mjs](index.mjs) 导入 `diagnose()` 可读取结构化诊断结果。最低检查涵盖宿主能力。各插件还可要求其他资源、包或特定后端版本。
