---
description: "Choose a signed GIS pack and start a private workbench. Manage workspaces, check the runtime and review API usage in one app."
---

# master_gis

English | [中文](README.zh.md)

## Summary

Choose a workspace and a scenario, then select **Launch master_gis** to open a private GIS workbench. The map shows the selected scenario. The launch bar lists every available pack.

## Table of Contents

- [Quick start](#quick-start)
- [Host setup](#host-setup)
- [Build](#build)
- [Dev Note](#dev-note)

<a id="quick-start"></a>
## Quick start

1. If the sidebar shows **Configure API Key**, select it and enter your DeepSeek API key in the system password dialog. The operating system stores the key. The WebView receives only its status.
2. On first use, master_gis automatically saves the single verified release, the offline `deepseek-flash` rates and a shared $3.00 API budget once the key is ready. With multiple releases or missing rates, open **Settings → Models & Policy** to choose a release and review the budget. A blank limit removes the cap. Confirm the rates and context limit for an unlisted model. The initial check runs offline. **Test connection (billable)** makes a paid request.
3. Select a shortcut on the map or choose a pack in the launch bar. **Custom** opens the pack checkboxes. **Launch master_gis** saves the workspace, verifies the packs and starts the workbench. **New** lets you set the workspace ID, runtime mode and container engine. A blank ID gets a unique name based on the pack.

The launcher follows the system light or dark appearance. When the system supplies a forced-colors palette, controls, keyboard focus indicators and status badges use system colors.

**Settings** opens four tabs. **Diagnostics** shows required checks and optional features such as the Xpra viewer. A failed check or policy setup blocks launch until you fix the issue and retry. **Models & Policy** shows usage, saved rates and the shared budget. You can edit timeouts, concurrency and minimum free disk space there. Close settings with **×**, `Escape` or a click outside the dialog.

The read-only **Resource Broker** panel in **Diagnostics** shows available and locked RAM, total RAM when reported, and active, quarantined, stale and orphaned lease counts. At zero available RAM, the launcher blocks startup. For `BROKER_EXHAUSTED`, wait for active work to finish and rerun the environment check. For `BROKER_QUARANTINED`, copy the `broker-cli.ts` inspection command shown in the panel and follow the [offline lease recovery steps on the Linux host](../../docs/gis/operations.md#recover-broker-leases).

To change a running workspace, preview the target in **Packs** and confirm the switch separately. Follow progress there. If startup fails, the launcher attempts to restore the previous packs. When recovery requires a fresh grant, **Authorize and restart GeoAI** starts the original saved configuration with a single-use grant. GeoAI development and plugin creation require a release staged with `--include-dev`.

**Stop master_gis** stops the selected workspace. Quitting requests shutdown of every running workspace and waits for the launcher core to exit. **Workspaces** shows the directory relative to `GIS_LAUNCHER_ROOT`. **Delete workspace** permanently removes a stopped workspace, its home directory and logs.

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

After building the renderer, run `node --test tests/window.mjs` with `GIS_PLAYWRIGHT` set to the local `playwright-core` `index.mjs` and `GIS_CHROMIUM` set to the local Chromium executable. Set `GIS_SCREENSHOT_DIR` to capture four home views and two settings views. This Chromium IPC mock serves the renderer locally under the desktop CSP and checks first-run setup, dialog keyboard behavior and bilingual layout at 1200 × 800 and 960 × 680. It also checks the requests sent for key setup, launch, pack switching and policy edits. Test the Tauri WebView and native password dialog separately in the desktop app.
