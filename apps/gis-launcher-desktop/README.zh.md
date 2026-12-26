---
description: "创建隔离的 GIS 实例，核验均衡整合包，查看宿主体检与共享用量，打开本地工作台。"
---

# GIS Launcher

[English](README.md) | 中文

## 概述

选择实例，勾选整合包后在私有窗口启动工作台。停止操作只结束该实例。退出启动器时，桌面端请求核心关闭全部实例并等待核心退出。删除已停止的实例将永久移除工作区、主目录和日志。

## 目录

- [宿主配置](#host-setup)
- [构建](#build)
- [开发备注](#dev-note)

<a id="host-setup"></a>
## 宿主配置

将 `GIS_LAUNCHER_TRUSTED_DIR` 设为[发行工具](../../scripts/gis-pack/README.zh.md)通过 `release-build` 生成的只读目录的绝对路径。桌面端核对编译时固定的 `launcher.json` 摘要、入口文件、依赖和权限后，启动固定摘要的 Node.js。将 `GIS_LAUNCHER_ROOT` 设为独立的私有数据目录，默认使用系统应用数据目录下的 `core`。

首次启动时选择一个已验签的发行版。若发行版安装在自动发现范围之外，将 `GIS_LAUNCHER_RELEASE_DIR` 设为 `install` 返回的版本目录并重启。向导会同时保存所选目录和验签摘要，并为已知模型预填版本化的离线美元估算费率。请核对或覆盖费率，填写并确认未知模型的费率，并按需设置共享预算。按[宿主策略](../../packages/gis/launcher-core/README.zh.md#host-policy)在系统密钥库存储凭据。向导会离线核对凭据与费率，并提供单独计费的连通探测。输入实例 ID 以选择由启动器管理的工作区，再选择场景。

界面列出签名发行版中的业务包与场景预设，并显示各场景的 `lib/` 领域依赖。验签会保存组合并显示核心返回的已签名发行清单的摘要。启动时保存改动并重新验签。若恢复原 GeoAI 开发包需要新授权，选择“重新授权并启动原开发包”，确认仅本次使用已保存的配置。启动器不会写入切换失败的选择。GeoAI 和插件创建要求打包时指定 `--include-dev`，每次验签或启动都要重新授权。旗舰包排除开发包。体检标明必需检查和可选能力，并提供适用于宿主系统的可复制命令。Windows 和 macOS 使用 OCI。

桌面端汇总显示全部实例的请求数、提示 Token、生成 Token 和总 Token。待结算预留计入占用。上限仅由宿主策略设置。编辑 `policy.json` 后，请退出并重新打开整个启动器。单独重启实例时，共享代理和账本仍使用原预算。核心缺少 Token 汇总时，界面显示未上报。清理失败后请检查实例日志和残留进程或容器，再重新启动。

桌面端每五秒查询一次启动器状态。

<a id="build"></a>
## 构建

从本目录执行。先构建前端，再让 Cargo 嵌入静态文件。在编译桌面端的环境中将 `GIS_LAUNCHER_BUILD_SHA256` 设为发行方独立提供的 `release-build` 输出摘要。缺少该摘要或文件已变更时，启动器会返回 `CHECK_LAUNCHER_PATHS`。请重新安装匹配的可信目录和桌面程序。

编译 Cargo 项目前，必须将 `GIS_LAUNCHER_NODE_SHA256` 设为独立核验过的目标 Node.js 可执行文件的 SHA-256 小写十六进制摘要。运行时将 `GIS_LAUNCHER_NODE` 设为该文件的绝对路径，或将 `node`（Windows 上为 `node.exe`）放在桌面程序旁。缺少摘要或校验失败时，启动器返回 `CHECK_LAUNCHER_NODE`。

在用 Cargo 编译前，将 `GIS_LAUNCHER_PYTHON_MANIFEST_SHA256` 设为 `sign.mjs python-manifest` 为目标平台和架构输出的 `python-runtime.json` 的 SHA-256 小写十六进制摘要。将匹配的 Python 3.13 或更高版本随应用放在 `python/` 目录中，并将该目录及清单放在启动器可执行文件旁。使用 macOS 应用包时，将两者放在 `Contents/Resources` 中。

启动时，启动器会核对清单与编译时固定的摘要，并校验随附运行时中的每个文件，再使用其中的解释器。缺少固定摘要或运行时、校验失败，或设置了 `GIS_LAUNCHER_PYTHON` 等环境变量来覆盖 Python 时，启动器会返回 `CHECK_LAUNCHER_PYTHON`。请重新安装匹配的运行时，清除覆盖 Python 的环境变量，再重新启动。

```sh
node build.mjs
node --test tests/model.test.mjs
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

前端直接使用仓库编译器，无需新增工作区包。将 `GIS_PLAYWRIGHT` 设为本地 playwright-core 的 index.mjs 路径，将 `GIS_CHROMIUM` 设为本地 Chromium 程序路径，执行 `node --test tests/window.mjs`。测试在本地拦截全部页面请求。原生构建需要完整的 Tauri v2 Cargo 缓存。IPC 测试可独立执行。交叉编译库无法证明原生窗口行为。
