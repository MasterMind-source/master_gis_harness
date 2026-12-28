---
description: "选择已签名的 GIS 整合包并启动私有工作台，在同一应用中管理工作区、检查运行环境和查看 API 用量。"
---

# GIS Launcher

[English](README.md) | 中文

## 概述

选择场景或整合包，点击**启动工作台**即可打开私有 GIS 工作台。首页显示工作区、整合包卡片、API 密钥状态和启动前需要处理的问题。

## 目录

- [快速开始](#quick-start)
- [宿主配置](#host-setup)
- [构建](#build)
- [开发备注](#dev-note)

<a id="quick-start"></a>
## 快速开始

1. 首次启动时，如果向导只找到一个已验签的发行版，就会自动选中。有多个发行版时，请在**设置与诊断**中选择。确认以美元计价的共享 API 预算，默认上限为 3.00 美元。点击**查看发行版、预算与费率**可修改金额，留空表示不设共享上限。向导会从离线表预填已知模型的费率。使用表中未列出的模型时，请填写并确认美元费率和上下文上限。
2. 点击 **API 密钥**状态按钮，打开操作系统原生密码弹窗。在弹窗中输入 DeepSeek API 密钥，由启动器保存到系统凭据库。密钥的输入和处理都在 WebView 外完成，WebView 显示的是凭据状态。向导会离线检查密钥与费率。另行测试连接会发出一笔计费请求。
3. 选择整合包，点击**启动工作台**。启动时会保存改动并核验所选整合包。新工作区的 ID 根据所选整合包生成，易读且唯一。如需自定义 ID，请在启动前打开**设置与诊断**。

**设置与诊断**默认收起。展开后可调整运行模式、容器引擎和整合包组合，也可以查看环境体检、模型费率、API 用量和启动器策略。焦点位于面板内时，按 `Escape` 收起面板并将焦点移回按钮。首页会提供处理启动阻塞项的入口。缺少 Xpra 导致 QGIS 交互窗口不可用等情况会显示为提示，必需检查通过后仍可启动。

工作区运行时，选择目标整合包，在**设置与诊断**中预览变化，再单独确认切换。可在同一面板查看进度。若目标启动失败，启动器会尝试恢复原整合包。若恢复需要新的 GeoAI 开发授权，请点击**重新授权并启动 GeoAI**，使用原保存配置启动。授权仅对本次启动有效。GeoAI 开发和插件创建要求发行版打包时指定 `--include-dev`。

点击**停止**可结束当前工作台。退出启动器时，桌面端会请求关闭所有运行中的工作区，并等待启动器核心退出。**设置与诊断**中的**删除工作区**会永久删除已停止的工作区及其主目录和日志。

<a id="host-setup"></a>
## 宿主配置

将 `GIS_LAUNCHER_TRUSTED_DIR` 设为[发行工具](../../scripts/gis-pack/README.zh.md)通过 `release-build` 生成的只读目录的绝对路径。桌面端核对编译时固定的 `launcher.json` 摘要、入口文件、依赖和权限后，启动固定摘要的 Node.js。将 `GIS_LAUNCHER_ROOT` 设为独立的私有数据目录，默认使用系统应用数据目录下的 `core`。

若发行版安装在自动发现范围之外，将 `GIS_LAUNCHER_RELEASE_DIR` 设为 `install` 返回的版本目录并重启。启动器会同时记录所选发行版和验签摘要。Windows 和 macOS 使用 OCI。凭据库和策略配置参见[宿主策略](../../packages/gis/launcher-core/README.zh.md#host-policy)。

用量面板汇总全部工作区的请求数、提示 Token、生成 Token 和总 Token。待结算预留计入占用。缺少 Token 汇总时，界面显示未上报。在界面保存策略或编辑 `policy.json` 后，请退出并重新打开启动器，使共享设置生效。若其他进程在编辑期间更新了策略，请重新载入并核对最新设置，再次保存。

桌面端每五秒查询一次启动器状态。

<a id="build"></a>
## 构建

从本目录执行。先构建前端，再让 Cargo 嵌入静态文件。在编译桌面端的环境中将 `GIS_LAUNCHER_BUILD_SHA256` 设为发行方独立提供的 `release-build` 输出摘要。缺少该摘要或文件已变更时，启动器会返回 `CHECK_LAUNCHER_PATHS`。请重新安装匹配的可信目录和桌面程序。

编译 Cargo 项目前，必须将 `GIS_LAUNCHER_NODE_SHA256` 设为独立核验过的目标 Node.js 可执行文件的 SHA-256 小写十六进制摘要。运行时将 `GIS_LAUNCHER_NODE` 设为该文件的绝对路径，或将 `node`（Windows 上为 `node.exe`）放在桌面程序旁。缺少摘要或校验失败时，启动器返回 `CHECK_LAUNCHER_NODE`。

在用 Cargo 编译前，将 `GIS_LAUNCHER_PYTHON_MANIFEST_SHA256` 设为 `sign.mjs python-manifest` 为目标平台和架构输出的 `python-runtime.json` 的 SHA-256 小写十六进制摘要。将匹配的 Python 3.13 或更高版本随应用放在 `python/` 目录中，并将该目录及清单放在启动器可执行文件旁。使用 macOS 应用包时，将两者放在 `Contents/Resources` 中。

启动时，启动器会核对清单与编译时固定的摘要，并校验随附运行时中的每个文件，再使用其中的解释器。缺少固定摘要或运行时、校验失败，或设置了 `GIS_LAUNCHER_PYTHON` 等环境变量来覆盖 Python 时，启动器会返回 `CHECK_LAUNCHER_PYTHON`。请重新安装匹配的运行时，清除覆盖 Python 的环境变量，再重新启动。

```sh
node build.mjs
node --test --test-isolation=none tests/model.test.mjs
# Windows dev-test IPC requires GIS_LAUNCHER_PYTHON (canonical Python 3.13+ path)
# and GIS_LAUNCHER_PYTHON_SHA256 (verified lowercase SHA-256).
cargo test --locked --offline --manifest-path src-tauri/ipc/Cargo.toml
```

Linux 需要 WebKitGTK 4.1 和 GTK 3 开发库。要运行最后一项本地启动测试，请将 `GIS_TEST_INSTALLED` 指向 `test-install` 返回的版本目录。

```sh
cargo check --offline -j 2 --manifest-path src-tauri/Cargo.toml
cargo test --offline -j 2 --manifest-path src-tauri/Cargo.toml
cargo build --offline -j 2 --manifest-path src-tauri/Cargo.toml
src-tauri/target/debug/gis-launcher-desktop
env -u GIS_LAUNCHER_PYTHON -u GIS_LAUNCHER_PYTHON_SHA256 -u GIS_HOST_PYTHON \
  cargo test --locked --offline --manifest-path src-tauri/ipc/Cargo.toml --test serve -- --ignored --exact signed_release_rejects_dev_install
cargo test --locked --offline --manifest-path src-tauri/ipc/Cargo.toml --test serve -- --ignored --exact signed_launch_stop_and_exit_while_running
```

Windows 构建需要 Edge WebView2、带 x64 MSVC 目标的 Rust 工具链、Visual Studio C++ 构建工具和 Windows SDK。构建前端后在开发者 PowerShell 中执行，并使用私有 NTFS 目录和采用 Linux 后端的 Docker Desktop 或 Podman。

```powershell
$env:GIS_LAUNCHER_ROOT = Join-Path $env:LOCALAPPDATA 'GISLauncher\core'
$env:GIS_LAUNCHER_TRUSTED_DIR = 'D:\GIS\Trusted'
cargo check --offline --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-msvc
cargo test --offline --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-msvc
cargo build --offline --release --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-msvc
.\src-tauri\target\x86_64-pc-windows-msvc\release\gis-launcher-desktop.exe
```

从 Linux 使用 Windows GNU 和 Apple Silicon Rust 目标交叉编译 IPC 库。交叉构建完整 Windows 应用还需配置好 MinGW-w64 编译器、链接器和 windres。运行时将入口指向 Windows 本机的核心。

```sh
cargo build --locked --offline --manifest-path src-tauri/ipc/Cargo.toml --lib --target x86_64-pc-windows-gnu
cargo build --locked --offline --manifest-path src-tauri/ipc/Cargo.toml --lib --target aarch64-apple-darwin
cargo build --offline --release --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-gnu
```

macOS 当前仅覆盖跨平台编译检查与单元测试，尚未完成 macOS 实机桌面验收。在具备 Xcode 命令行工具、macOS SDK 和两个 Rust 目标的 Mac 上可分别构建两种架构，并在宿主可执行的架构上运行测试。

```sh
export SDKROOT="$(xcrun --sdk macosx --show-sdk-path)"
cargo test --offline --manifest-path src-tauri/Cargo.toml
cargo build --offline --release --manifest-path src-tauri/Cargo.toml --target aarch64-apple-darwin
cargo build --offline --release --manifest-path src-tauri/Cargo.toml --target x86_64-apple-darwin
```

<a id="dev-note"></a>
## 开发备注

构建前端后，将 `GIS_PLAYWRIGHT` 设为本地 `playwright-core` 的 `index.mjs` 路径，将 `GIS_CHROMIUM` 设为本地 Chromium 程序路径，然后执行 `node --test tests/window.mjs`。此 Chromium IPC mock 在本地加载前端，检查首次启动流程、面板键盘操作和 1200 × 800 与 960 × 680 下的中英文布局，也检查密钥设置、启动、整合包切换和策略编辑发出的请求。Tauri WebView 和原生密码弹窗需在桌面应用中单独测试。
