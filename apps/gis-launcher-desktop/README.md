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

Set `GIS_LAUNCHER_TRUSTED_DIR` to the absolute read-only directory produced by [release-build](../../scripts/gis-pack/README.md). The desktop checks the built-in digest of `launcher.json`, the entry files, dependencies and permissions before starting a pinned Node.js executable. Use a separate private data directory for `GIS_LAUNCHER_ROOT`, which defaults to `core` under the OS application data directory.

On first launch, select a verified signed release. For an installation outside the discovery locations, set `GIS_LAUNCHER_RELEASE_DIR` to the version directory returned by `install` and restart. The wizard saves the directory and its verified digest together. It prefills the versioned offline USD estimates for known models. Review or override the rates, explicitly confirm rates for an unlisted model, and set an optional shared budget. Store the credential in the system keyring as described in [Host policy](../../packages/gis/launcher-core/README.md#host-policy). The wizard checks the credential and tariff offline and offers a separate billable connection probe. Choose an instance ID for its managed workspace, then select a scenario.

The renderer lists the packs and presets from the authenticated release and shows each scenario’s `lib/` domain dependencies. Verify saves the composition and displays the signed release manifest digest returned by the core. Start saves changed settings and verifies again. If restoring the previous GeoAI development pack requires a fresh grant, confirm the one-time launch of the saved configuration. The failed selection stays unsaved. GeoAI and plugin creation require a release staged with `--include-dev` and a fresh grant for each verify or start. Flagship excludes development. Doctor identifies required checks and optional capabilities and offers copyable commands for the host. Use OCI on Windows and macOS.

The shell displays requests, prompt tokens, completion tokens and total tokens across all instances. Pending reservations count toward committed amounts. Only host policy sets a cap. After editing `policy.json`, quit and reopen the entire launcher. Restarting an instance leaves the shared proxy and ledger on the old budget. Missing token totals display as unavailable. A failed cleanup requires inspection of instance logs and remaining processes or containers before relaunch.

The desktop polls launcher status every five seconds.

<a id="build"></a>
## Build

Run from this directory and build the renderer before Cargo embeds it. Export `GIS_LAUNCHER_BUILD_SHA256` in the desktop build environment using the digest the publisher supplied independently from `release-build`. A missing pin or changed files cause `CHECK_LAUNCHER_PATHS` at launch. Reinstall the matching trusted directory and desktop executable.

Before compiling with Cargo, set the required `GIS_LAUNCHER_NODE_SHA256` to the independently verified lowercase hexadecimal SHA-256 digest of the target Node.js executable. At runtime, set `GIS_LAUNCHER_NODE` to its absolute path or place `node` (`node.exe` on Windows) beside the desktop executable. A missing or mismatched pin causes `CHECK_LAUNCHER_NODE`.

Before compiling with Cargo, set `GIS_LAUNCHER_PYTHON_MANIFEST_SHA256` to the lowercase hexadecimal SHA-256 digest of `python-runtime.json` printed by `sign.mjs python-manifest` for the target platform and architecture. Deploy the matching bundled Python 3.13 or later in `python/` and its manifest beside the launcher executable. For a macOS app bundle, place both in `Contents/Resources`.

At startup, the launcher checks the manifest against the build-time digest and verifies every file in the bundled runtime before using its interpreter. A missing pin or runtime, a verification failure, or an environment override such as `GIS_LAUNCHER_PYTHON` causes `CHECK_LAUNCHER_PYTHON`. Reinstall the matching runtime and clear any Python overrides before relaunching.

```sh
node build.mjs
node --test tests/model.test.mjs
# Windows dev-test IPC requires GIS_LAUNCHER_PYTHON (canonical Python 3.13+ path)
# and GIS_LAUNCHER_PYTHON_SHA256 (verified lowercase SHA-256).
cargo test --locked --offline --manifest-path src-tauri/ipc/Cargo.toml
```

Linux needs WebKitGTK 4.1 and GTK 3 development libraries. For the final local launch test, point `GIS_TEST_INSTALLED` at the version directory returned by `test-install`.

```sh
cargo check --offline -j 2 --manifest-path src-tauri/Cargo.toml
cargo test --offline -j 2 --manifest-path src-tauri/Cargo.toml
cargo build --offline -j 2 --manifest-path src-tauri/Cargo.toml
src-tauri/target/debug/gis-launcher-desktop
env -u GIS_LAUNCHER_PYTHON -u GIS_LAUNCHER_PYTHON_SHA256 -u GIS_HOST_PYTHON \
  cargo test --locked --offline --manifest-path src-tauri/ipc/Cargo.toml --test serve -- --ignored --exact signed_release_rejects_dev_install
cargo test --locked --offline --manifest-path src-tauri/ipc/Cargo.toml --test serve -- --ignored --exact signed_launch_stop_and_exit_while_running
```

Windows requires Edge WebView2, Rust with the x64 MSVC target, Visual Studio C++ Build Tools and the Windows SDK. Use Developer PowerShell after the renderer build. Use a private NTFS root and Docker Desktop or Podman with a Linux backend.

```powershell
$env:GIS_LAUNCHER_ROOT = Join-Path $env:LOCALAPPDATA 'GISLauncher\core'
$env:GIS_LAUNCHER_TRUSTED_DIR = 'D:\GIS\Trusted'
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

The frontend uses the workspace compiler without a workspace package. Run `node --test tests/window.mjs` with `GIS_PLAYWRIGHT` set to the local playwright-core index.mjs and `GIS_CHROMIUM` set to the local Chromium binary. The test intercepts all page requests locally. Native builds require a populated Tauri v2 Cargo cache. The IPC tests run separately. A cross-compiled library does not establish native window behavior.
