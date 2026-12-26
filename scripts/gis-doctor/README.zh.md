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

JSON 报告使用 `schemaVersion: 2`。`--env-spec` 输入使用 `schemaVersion: 1`。所有必需检查均返回 `ok` 时，Profile 为就绪状态。缺少 `xpra`、`xpra-html5` 或 `gdal_translate` 等可选依赖时返回 `warn`，并标记该 Profile 的可选功能受限。前置条件不可用时，检查返回 `skip`。未通过的检查提供标明平台的 `remediation` 命令。终端输出当前平台的命令。macOS 和 Windows 上，原生 Profile 的命令指引用户进入 Linux 环境。所选 Profile 全部就绪时 CLI 返回 0，必需能力不可用时返回 1，参数或输入无效时返回 2。

可选的 `gdal_translate` 检查在原生 QGIS worker 的 `/usr/bin:/bin` 路径中查找可执行文件。缺少该命令时，`gdal:cliprasterbyextent` 无法运行。手动转换栅格时可使用宿主 PATH 中的其他位置。

终端报告列出各配置的 `bwrap`、用户命名空间和本地引擎状态。JSON 的 `restart` 字段给出重启步骤。切换前先确认目标配置就绪，等待当前工作完成，向原 `dsh` 进程发送一次 `SIGTERM`，等待资源释放和进程退出。用 `ss -H -lntp` 确认原端口已释放。如果端口仍被占用，先核对监听进程。运行 `dsh --profile <profile>` 启动目标配置，在浏览器中用新地址重新认证并新建会话。运行中的进程不能热切换配置。

按仓库启动示例将 `DSH_FS_READ_ROOTS` 设为 `GIS_WORKSPACE_ROOT`，限制原生文件读取。GIS 工作台禁用通用 Shell。构建后运行 `node --test scripts/gis-doctor/isolation.test.mjs`，在本机检查底层 `bwrap` 对 Bash 和 Python 的写入限制、原生文件访问和 GIS 栅格读取。默认 `workspace-write` 允许进程读取工作区外的宿主文件。

<a id="path-resolution"></a>

## 路径解析

[环境规范](env-spec.json)记录 Profile 要求、版本范围和按顺序尝试的绝对路径。使用 `--env-spec <path>` 指定其他规范。通过 `--config <json>` 传入 JSON 文件或内联 JSON 对象来提供部署配置。例如，将 `profiles.gis-3d-survey.plugins.gis-3d-web.pythonPath` 设为该插件 Cordis 配置中的 Python 可执行文件。探测依次检查 Profile 配置、顶层配置和规范中的环境变量。所有覆盖值都使用规范化的绝对路径。显式覆盖值无效时，修正后再试。

JSON 报告以 `hostPython` 标识宿主 Python，以 `workerPython` 标识 worker Python。通过 `GIS_HOST_PYTHON` 配置沙箱启动器的 Python，通过 `GIS_BACKEND_PYTHON` 配置提供 GDAL 的默认 worker Python。可选的 `gpuPython` 检查探测 `GIS_GPU_PYTHON_ROOT` 下的独立 Linux CPython 3.12 安装。GPU 镜像构建准备也使用此路径。该检查报告解释器架构和 ABI。

QGIS 接受可执行文件路径或安装前缀。使用前缀时先解析 `bin/qgis_process`，文件不存在时再解析 `bin/qgis`。Schema Clean 的 PROJ 数据库覆盖值指定证据中计算哈希的文件。GDAL 探测会报告 OSR 实际使用的搜索路径。JSON 报告记录文件的选定路径、配置来源、规范路径和 SHA-256。

从 [index.mjs](index.mjs) 导入 `diagnose()` 可读取结构化诊断结果。最低检查涵盖宿主能力。各插件还可要求其他资源、包或特定后端版本。
