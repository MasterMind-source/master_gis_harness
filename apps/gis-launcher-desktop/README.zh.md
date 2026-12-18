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

使用可信仓库、Node 24.9+、工作区已有的 TypeScript、已构建的 DSH CLI 和启动器核心。将 `GIS_LAUNCHER_ROOT` 设为专用绝对目录，或使用系统应用数据目录下的 `core` 子目录。启动前配置 [policy.json 和系统密钥库](../../packages/gis/launcher-core/README.zh.md#host-policy)。默认入口是构建仓库的 `packages/gis/launcher-core/lib/cli.js`。在其他主机上将 `GIS_LAUNCHER_CORE` 设为当地可信入口的绝对路径，保留同目录文件。确保 PATH 包含 Node。

界面列出 W2 的 17 个选项。验签会保存组合并显示核心返回的签名索引摘要。启动时再次保存和验签。旗舰包排除开发包。勾选 GeoAI 开发包时须确认，每次验签或启动都要重新授权。修复依赖后可重新体检。Windows 和 macOS 使用 OCI。

桌面端汇总显示全部实例的请求数、提示 Token、生成 Token 和总 Token。待结算预留计入占用。上限仅由宿主策略设置。核心缺少 Token 汇总时，界面显示未上报。桌面端仅读取核心响应。清理失败后请检查实例日志和残留进程或容器，再重新启动。

<a id="build"></a>
## 构建

从本目录执行。以下命令假设目标工具链、SDK 和 crate 缓存已经就绪。先构建前端，再让 Cargo 嵌入静态文件。产物是依赖宿主的可执行文件，需要保留仓库并单独配置私有根目录。

```sh
node build.mjs
node --test tests/model.test.mjs
cargo test --locked --offline --manifest-path src-tauri/ipc/Cargo.toml
```

Linux 需要 WebKitGTK 4.1 和 GTK 3 开发库。16 GiB 主机使用两个编译任务。如有 W2 测试包，将 `GIS_TEST_PACKS` 指向包含测试公钥的已签名均衡包目录。最后一条命令运行本地启动测试，无模型调用。

```sh
cargo check --offline -j 2 --manifest-path src-tauri/Cargo.toml
cargo test --offline -j 2 --manifest-path src-tauri/Cargo.toml
cargo build --offline -j 2 --manifest-path src-tauri/Cargo.toml
src-tauri/target/debug/gis-launcher-desktop
cargo test --locked --offline --manifest-path src-tauri/ipc/Cargo.toml -- --include-ignored --test-threads=1
```

Windows 测试机 `win-test` 需要 Edge WebView2、带 x64 MSVC 目标的 Rust 1.100.1、Visual Studio C++ 构建工具和 Windows SDK。构建前端后在开发者 PowerShell 中执行。使用私有 NTFS 目录和采用 Linux 后端的 Docker Desktop。

```powershell
$env:GIS_LAUNCHER_ROOT = Join-Path $env:LOCALAPPDATA 'GISLauncher\core'
$env:GIS_LAUNCHER_CORE = (Resolve-Path '..\..\packages\gis\launcher-core\lib\cli.js').Path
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

macOS 认证范围为 `CROSS_COMPILE_AND_UNIT_VERIFIED_ONLY`。在具备 Xcode 命令行工具、macOS SDK 和两个 Rust 目标的 Mac 上分别构建两种架构。仅在宿主可执行的架构上运行测试。此分类不代表通过 macOS 实机验收。

```sh
export SDKROOT="$(xcrun --sdk macosx --show-sdk-path)"
cargo test --offline --manifest-path src-tauri/Cargo.toml
cargo build --offline --release --manifest-path src-tauri/Cargo.toml --target aarch64-apple-darwin
cargo build --offline --release --manifest-path src-tauri/Cargo.toml --target x86_64-apple-darwin
```

<a id="dev-note"></a>
## 开发备注

前端直接使用仓库编译器，无需新增工作区包。将 `GIS_PLAYWRIGHT` 设为本地 playwright-core 的 index.mjs 路径，将 `GIS_CHROMIUM` 设为本地 Chromium 程序路径，执行 `node --test tests/window.mjs`。测试在本地拦截全部页面请求。原生构建需要完整的 Tauri v2 Cargo 缓存。IPC 测试可独立执行。交叉编译库无法证明原生窗口行为。
