---
description: "Create isolated GIS instances, verify balanced packs, inspect host health and shared usage, and open a local workbench."
---

# GIS Launcher

English | [中文](README.zh.md)

## Summary

Choose an instance, select packs and start the workbench in a private window. Stop ends that instance. Quitting the launcher asks the core to drain every instance and waits for its exit. Deleting a stopped instance permanently removes its workspace, home and logs.

## Table of Contents

- [Host setup](#host-setup)
- [Build](#build)
- [Dev Note](#dev-note)

<a id="host-setup"></a>
## Host setup

Use a trusted checkout with Node 24.9+, installed workspace TypeScript, the built DSH CLI and a built launcher-core. Set `GIS_LAUNCHER_ROOT` to a dedicated absolute directory or use the `core` subdirectory of the OS application data directory. Configure [policy.json and the OS keyring](../../packages/gis/launcher-core/README.md#host-policy) before launch. The default entry is the build checkout's `packages/gis/launcher-core/lib/cli.js`. On another host set `GIS_LAUNCHER_CORE` to the absolute path of that host's trusted entry, with its sibling files intact. Keep Node on PATH.

The renderer lists the composable packs and presets reported by the core. Verify saves the composition and displays the signed index digest returned by the core. Start saves and verifies again. Flagship excludes development. Selecting GeoAI development requires confirmation, and each verify or start requires a fresh grant. Run the host check again after fixing prerequisites. Use OCI on Windows and macOS.

The shell displays requests, prompt tokens, completion tokens and total tokens across all instances. Pending reservations count toward committed amounts. Only host policy sets a cap. Missing token totals display as unavailable. The shell reads only core replies. A failed cleanup requires inspection of instance logs and remaining processes or containers before relaunch.

<a id="build"></a>
## Build

Run from this directory. The commands assume preinstalled target toolchains, SDKs and cached crates. Compile the renderer before Cargo embeds it. The output is a host-dependent executable. It requires the checkout and a separately configured private root.

```sh
node build.mjs
node --test tests/model.test.mjs
cargo test --locked --offline --manifest-path src-tauri/ipc/Cargo.toml
```

Linux needs WebKitGTK 4.1 and GTK 3 development libraries. Use two jobs on a 16 GiB host. For local launch tests, export `GIS_TEST_PACKS` pointing to the signed balanced pack directory with its test public key. The last command runs the local launch test without a model call.

```sh
cargo check --offline -j 2 --manifest-path src-tauri/Cargo.toml
cargo test --offline -j 2 --manifest-path src-tauri/Cargo.toml
cargo build --offline -j 2 --manifest-path src-tauri/Cargo.toml
src-tauri/target/debug/gis-launcher-desktop
cargo test --locked --offline --manifest-path src-tauri/ipc/Cargo.toml -- --include-ignored --test-threads=1
```

Windows requires Edge WebView2, Rust with the x64 MSVC target, Visual Studio C++ Build Tools and the Windows SDK. Use Developer PowerShell after the renderer build. Use a private NTFS root and Docker Desktop or Podman with a Linux backend.

```powershell
$env:GIS_LAUNCHER_ROOT = Join-Path $env:LOCALAPPDATA 'GISLauncher\core'
$env:GIS_LAUNCHER_CORE = (Resolve-Path '..\..\packages\gis\launcher-core\lib\cli.js').Path
cargo check --offline --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-msvc
cargo test --offline --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-msvc
cargo build --offline --release --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-msvc
.\src-tauri\target\x86_64-pc-windows-msvc\release\gis-launcher-desktop.exe
```

Cross-compile the IPC library from Linux with the Windows GNU and Apple Silicon Rust targets. For a full Windows cross-build, use a preconfigured MinGW-w64 compiler, linker and windres. Point the executable at the Windows copy of the core.

```sh
cargo build --locked --offline --manifest-path src-tauri/ipc/Cargo.toml --lib --target x86_64-pc-windows-gnu
cargo build --locked --offline --manifest-path src-tauri/ipc/Cargo.toml --lib --target aarch64-apple-darwin
cargo build --offline --release --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-gnu
```

macOS support is currently limited to cross-compilation checks and unit tests; native macOS desktop execution has not yet been certified on hardware. On a Mac with Xcode command line tools, a macOS SDK and both Rust targets, build each architecture separately and run tests on the host architecture.

```sh
export SDKROOT="$(xcrun --sdk macosx --show-sdk-path)"
cargo test --offline --manifest-path src-tauri/Cargo.toml
cargo build --offline --release --manifest-path src-tauri/Cargo.toml --target aarch64-apple-darwin
cargo build --offline --release --manifest-path src-tauri/Cargo.toml --target x86_64-apple-darwin
```

<a id="dev-note"></a>
## Dev Note

The frontend uses the checkout compiler without a workspace package. Run `node --test tests/window.mjs` with `GIS_PLAYWRIGHT` set to the local playwright-core index.mjs and `GIS_CHROMIUM` set to the local Chromium binary. The test intercepts all page requests locally. Native builds require a populated Tauri v2 Cargo cache. The IPC tests run separately. A cross-compiled library does not establish native window behavior.
