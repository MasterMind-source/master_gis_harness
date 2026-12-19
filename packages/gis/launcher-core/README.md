---
description: "Verify signed GIS packs, launch isolated DSH instances and account for DeepSeek Messages locally."
kind: package-reference
---

# @deepseek-ai/dsh-gis-launcher-core

English | [中文](README.zh.md)

## Summary

Run multiple workbenches under one local budget. Each instance keeps a separate DSH home and workspace and shares the user’s `GIS_RESOURCE_BROKER_DB` path. The launcher checks signed balanced packs before starting the GIS profile and keeps the provider key on the trusted host.

## Table of Contents

- [Usage](#usage)
- [Host policy](#host-policy)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

Run from this package with Node 24.9+ and a dedicated absolute local directory in `root`. On Windows use a private NTFS directory such as `D:\GIS\Launcher`. Use lowercase ASCII letters, digits, underscores and hyphens for IDs. Start with a letter or digit and avoid device names. After the workspace build, use `node lib/cli.js` in place of `node src/cli.ts`. Keep `lib/bridge.js` alongside the launcher.

```sh
node src/cli.ts "$root" create '{"id":"map","mode":"native","packs":["gis-pack-vector-data","gis-pack-cartography-pro"]}'
node src/cli.ts "$root" select '{"id":"map"}'
node src/cli.ts "$root" list
```

Use `gis-doctor` with `{"mode":"oci"}` or `{"mode":"native"}`. Native mode checks the GDAL Python bindings with an in-memory raster. The response includes `hardwareProfile` with host resources, driver detection and verified readiness for the selected sandbox mode. Launch prerequisites continue to use `checks` and `ready`. Use OCI on Windows and macOS. Set `engine` to `docker` or `podman`. The `update` action replaces settings. The `delete` action requires the explicit ID and removes the stopped instance including its data and logs.

Run `serve` with private stdin/stdout pipes. Send one JSON object per line, such as `{"action":"start","id":"map"}`. Responses contain `result` or `error`. Keep the returned Web URL and token in memory. Use `verify` to preview the overlay, `usage` to check charges and `stop` to revoke one session. EOF or `shutdown` stops all hosts. A foreground CLI `start` owns the root until interrupted. Only a pipe receives the Web token. Both `usage` and `list.usage` return shared `promptTokens`, `completionTokens` and `totalTokens` from the ledger. Pending requests contribute no tokens until the provider reports usage. The first `list` also loads selectable `packOptions` from the pack compiler in the configured checkout. Without a `checkout` setting it uses the checkout containing the launcher. Saved instances can keep `gis-pack-cartography` as a compatibility choice. Verification resolves it to `gis-pack-cartography-pro`.

## Host policy

Place `policy.json` in the root before starting the owner. Supply absolute paths for `checkout` (trusted built GIS tree with pack tooling and Python 3.13+), `directory` (balanced archives) and `publicKey` (independently pinned Ed25519 PEM). The [validator](../../../scripts/gis-pack/business.py) checks the v3/v5 manifest inventory, nested packages and payload hashes. The [compiler](../bundle-manifest/compile.mjs) loads installed modules from the trusted checkout. Developer selection requires `--authorize-geoai-dev` or IPC `authorizeGeoaiDev: true` on each invocation. Flagship excludes it.

Set `rates` by model with positive integer `context` (provider upper bound on combined tokens), `input` and `output` (billionths of the chosen currency per token). Count cached tokens at the input rate. Set `budgetCap` in the same integer currency units or omit it for uncapped accounting. The ledger reserves the full context at the higher rate. Configure conservative bounds. The default `concurrency` is four and `minBytes` is 1 GiB.

Use service `gis-launcher-core`, account `deepseek` with libsecret or macOS Keychain. Windows uses a current-user DPAPI-protected PowerShell PSCredential at `%LOCALAPPDATA%\gis-launcher-core\deepseek.xml`. If the file is absent, the launcher reads the generic Windows Credential Manager entry `gis-launcher-core/deepseek` through Python. Use an interactive login. A failed lookup blocks forwarding. On Linux, `--authorize-memory` explicitly allows this process to read `DEEPSEEK_API_KEY` from the host-configured local env file in memory without exposing it to child containers. For a shared configuration with `API_KEY`, the configured `API_MODEL` must match the request and `API_BASE_URL` must resolve to `https://api.deepseek.com/`. Never mount the launcher root or its `host` directory in compute containers.

Set `GIS_RESOURCE_BROKER_DB` to a shared private SQLite path on the Host to use the same reservations across launched GIS instances. The launcher forwards that configuration to the Web Host and its GIS workers.

## Dev Note

Run `node --test --test-concurrency=1 tests/*.test.mjs` from this package. For [offline integration](tests/w2.integration.mjs), set `GIS_TEST_CHECKOUT` to the built repository and `GIS_TEST_PACKS` to the signed balanced test pack directory. On an interactive Windows desktop run `node --test tests/windows-credential.mjs` to check a temporary generic credential and its deletion.

## Model Experience

### Pack selection

#### What the model sees

The selected GIS overlay determines the tools and context. The proxy accepts DSH `/v1/messages` requests with one request ID and a session Bearer token. For single requests the host can issue a single-use token with a lifetime in milliseconds. The proxy consumes it on admission, including malformed requests.

#### Token effect

The launcher adds no prompt. The ledger counts provider input, cache reads and writes, and output.

#### KV Cache effect

Changing pack composition can change the request prefix.

## Known Limitations and Deferred Work

- Only the fixed DeepSeek Messages endpoint over public IPv4 is enabled. The launcher has no Files API or automatic reconciliation. Inspect pending requests against provider records before manual settlement. Preserve the database and WAL together after a fault.
- Check the instance log under `instances/<id>/logs` for cleanup failures. It stores lifecycle metadata only. OCI recovery recognizes task mounts inside that workspace. Verify native keyrings, engines and process teardown on each target OS before deployment.
