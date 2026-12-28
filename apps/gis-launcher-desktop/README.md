---
description: "Choose a signed GIS pack and start a private workbench. Manage workspaces, check the runtime and review API usage in one app."
---

# GIS Launcher

English | [中文](README.zh.md)

## Summary

Choose a scene or pack and select **Start Workbench** to open a private GIS workbench. The main view shows your workspaces, pack cards, API key status and any issue that needs attention before launch.

## Table of Contents

- [Quick start](#quick-start)
- [Host setup](#host-setup)
- [Build](#build)
- [Dev Note](#dev-note)

<a id="quick-start"></a>
## Quick start

1. On first launch, the guide selects the release automatically when it finds exactly one verified release. With multiple releases, choose one under **Settings & Diagnostics**. Confirm the shared API budget in USD. The default is $3.00. Open **Review release, budget and rates** to edit the amount or leave it blank for no shared cap. Known model rates are filled from the offline rate table. For an unlisted model, enter and confirm its USD rates and context limit.
2. Select the **API key** status button to open the native operating system password dialog. Enter the DeepSeek API key there for storage in the system credential store. Key entry and handling stay outside the WebView, which displays credential status. The guide checks the key and rates offline. The separate connection test makes a billable request.
3. Choose a pack and select **Start Workbench**. The launcher saves changes and verifies the selected packs as part of launch. New workspaces get a readable, unique ID based on the pack. To set your own ID, open **Settings & Diagnostics** before launching.

**Settings & Diagnostics** starts collapsed. Open it to change runtime mode, container engine or the pack combination, and to review environment checks, model rates, API usage and launcher policy. Press `Escape` while the panel has focus to close it and return focus to its button. The main view links to fixes for launch blockers. An unavailable optional feature, such as interactive QGIS windows without Xpra, appears as a notice and allows launch when the required checks pass.

For a running workspace, choose the target pack, preview the changes in **Settings & Diagnostics**, then confirm the switch separately. Follow its progress in the same panel. If the target fails to start, the launcher attempts to restore the previous packs. When that recovery requires a fresh GeoAI development grant, use **Authorize and restart GeoAI** to start with the original saved settings. The grant applies to that launch only. GeoAI development and plugin creation require a release staged with `--include-dev`.

**Stop** ends the selected workbench. Quitting the launcher asks all running workspaces to shut down and waits for the launcher core to exit. **Delete workspace** in **Settings & Diagnostics** permanently removes a stopped workspace, its home directory and its logs.

<a id="host-setup"></a>
## Host setup

Set `GIS_LAUNCHER_TRUSTED_DIR` to the absolute read-only directory produced by [release-build](../../scripts/gis-pack/README.md). The desktop checks the built-in digest of `launcher.json`, the entry files, dependencies and permissions before starting a pinned Node.js executable. Use a separate private data directory for `GIS_LAUNCHER_ROOT`, which defaults to `core` under the OS application data directory.

For a release installed outside the discovery locations, set `GIS_LAUNCHER_RELEASE_DIR` to the version directory returned by `install` and restart. The launcher records the selected release and its verified digest together. Use OCI on Windows and macOS. See [Host policy](../../packages/gis/launcher-core/README.md#host-policy) for credential store and policy setup.

The usage panel shows requests, prompt tokens, completion tokens and total tokens across all workspaces. Pending reservations count toward committed amounts. Missing token totals display as unavailable. Quit and reopen the launcher after saving policy changes or editing `policy.json` to apply the shared settings. If another process updates the policy while you are editing it, reload and review the latest values before saving again.

The desktop polls launcher status every five seconds.

<a id="build"></a>
## Build

Run from this directory and build the renderer before Cargo embeds it. Export `GIS_LAUNCHER_BUILD_SHA256` in the desktop build environment using the digest the publisher supplied independently from `release-build`. A missing pin or changed files cause `CHECK_LAUNCHER_PATHS` at launch. Reinstall the matching trusted directory and desktop executable.

Before compiling with Cargo, set the required `GIS_LAUNCHER_NODE_SHA256` to the independently verified lowercase hexadecimal SHA-256 digest of the target Node.js executable. At runtime, set `GIS_LAUNCHER_NODE` to its absolute path or place `node` (`node.exe` on Windows) beside the desktop executable. A missing or mismatched pin causes `CHECK_LAUNCHER_NODE`.

Before compiling with Cargo, set `GIS_LAUNCHER_PYTHON_MANIFEST_SHA256` to the lowercase hexadecimal SHA-256 digest of `python-runtime.json` printed by `sign.mjs python-manifest` for the target platform and architecture. Deploy the matching bundled Python 3.13 or later in `python/` and its manifest beside the launcher executable. For a macOS app bundle, place both in `Contents/Resources`.

At startup, the launcher checks the manifest against the build-time digest and verifies every file in the bundled runtime before using its interpreter. A missing pin or runtime, a verification failure, or an environment override such as `GIS_LAUNCHER_PYTHON` causes `CHECK_LAUNCHER_PYTHON`. Reinstall the matching runtime and clear any Python overrides before relaunching.

```sh
node build.mjs
node --test --test-isolation=none tests/model.test.mjs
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

After building the renderer, run `node --test tests/window.mjs` with `GIS_PLAYWRIGHT` set to the local `playwright-core` `index.mjs` and `GIS_CHROMIUM` set to the local Chromium executable. This Chromium IPC mock serves the renderer locally and checks onboarding, drawer keyboard behavior and bilingual layout at 1200 × 800 and 960 × 680. It also checks the requests sent for key setup, launch, pack switching and policy edits. Test the Tauri WebView and native password dialog separately in the desktop app.
