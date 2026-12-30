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

Use Node 24.9+ and Python 3.13+. Point `GIS_LAUNCHER_TRUSTED_DIR` at the separately installed read-only launcher and set `root` to an absolute private data directory. Use lowercase ASCII letters, digits, underscores and hyphens for instance IDs. Start with a letter or digit and avoid device names.

Release verification, the host Python check, Windows generic credential reads and sandbox control use `trustedPython`. Windows and custom interpreters require a canonical absolute `GIS_LAUNCHER_PYTHON` path and lowercase hexadecimal `GIS_LAUNCHER_PYTHON_SHA256` digest. Unix defaults to checking ownership and permissions of the system interpreter resolved from `/usr/bin/python3` and its parent directories.

```sh
node "$GIS_LAUNCHER_TRUSTED_DIR/packages/gis/launcher-core/src/cli.ts" "$root" create '{"id":"map","mode":"native","packs":["gis-pack-vector-data","gis-pack-cartography-pro"]}'
node "$GIS_LAUNCHER_TRUSTED_DIR/packages/gis/launcher-core/src/cli.ts" "$root" select '{"id":"map"}'
node "$GIS_LAUNCHER_TRUSTED_DIR/packages/gis/launcher-core/src/cli.ts" "$root" list
```

Use `gis-doctor` with `{"mode":"oci"}` or `{"mode":"native"}`. Native mode checks the required GDAL Python bindings with an in-memory raster. The Linux Xpra extras and both `gdal_translate` checks are optional. The host CLI uses the host PATH for manual conversion. The native worker check uses `/usr/bin:/bin`, where QGIS needs the executable for `gdal:cliprasterbyextent`. Missing extras set `degraded` and leave `ready` to the required checks. Failed checks carry platform-specific `remediation` entries. The response includes `hardwareProfile` with host resources, driver detection and verified readiness for the selected sandbox mode. Use OCI on Windows and macOS. Optional `engine` (`docker` or `podman`) and `packs` select the deployment to check. Each capability lists affected packs and tools. The `update` action replaces settings. The `delete` action requires the explicit ID and removes the stopped instance including its data and logs.

Startup and `gis-doctor` use the same policy threshold, `minBytes`. A check through the running launcher also rechecks each live instance on its own volume and sandbox, including its selected OCI engine. It atomically replaces the private version 2 readiness report with the observation time, profile result and capability statuses for the selected packs and deployment. Discovery discards expired readiness until another check or launch.

On Linux Docker, Doctor can retry a failed physical GPU probe with the reviewed trainer's NVML-verified device mapping. GPU readiness requires a successful CUDA computation in the pinned local GPU image with networking disabled.

Interactive `gis-doctor` can return `hints` for `FAKE_IP_PROXY_DETECTED`, read-only capacity and stale lease counts under `RESOURCE_BROKER_CAPACITY`, or `RESOURCE_BROKER_INSPECTION_UNAVAILABLE`. The desktop appends localized hints to its `detail` text. Advisory hints leave `ready` and `degraded` unchanged.

On Linux, `--authorize-memory` skips the desktop keyring prerequisite in both reports. Startup and forwarding still require a valid host credential for the model.

Only the native desktop’s private `serve` pipes accept `init-credential` and `take-workbench-reload`. On Windows, a Host that exits before tree termination leaves cleanup unconfirmed. Unconfirmed cleanup of an instance’s OCI Doctor probe is recorded in the instance log and fails stop verification. Pack switching requires manual recovery when cleanup is unconfirmed.

Run `serve` with private stdin/stdout pipes. Send one JSON object per line, such as `{"action":"start","id":"map"}`. Responses contain `result` or `error`. Keep the returned Web URL and token in memory. Use `verify` to preview the overlay, `usage` to check charges and `stop` to revoke one session. EOF or `shutdown` stops all hosts. A foreground CLI `start` owns the root until interrupted. Only a pipe receives the Web token. Both `usage` and `list.usage` return shared `promptTokens`, `completionTokens` and `totalTokens` from the ledger. Pending requests contribute no tokens until the provider reports usage. With a release configured, `list` loads `packOptions` from the verified installation.

## Host policy

Follow the [release procedure](../../../scripts/gis-pack/README.md) for `release-build`, `stage`, `sign`, `verify` and `install`. Set `directory` in `root/policy.json` (`policy.directory`) to the absolute version path returned by `install`. List, verify and start check the pinned publisher, manifest signature, runtime files and pack digests. The developer pack requires an explicit installation choice and a separate grant for each use via `--authorize-geoai-dev` or IPC `authorizeGeoaiDev: true`. It cannot be combined with flagship.

Place an optional `pack-config.json` directly under the canonical private `instances/<id>` directory to configure that instance's selected GIS plugins. Keep the file owner-only and free of credentials. `verify` and `start` pass it to the signed pack compiler. Use full deployment settings keyed by `gis-` plugin ID. Keep settings and data paths within the grants for the selected packs. The Web Host defaults to the instance's private `assets` and `asset-imports` roots.

On launch, the instance's private `workspace` becomes the saved default in `home/storages/workspace.json`. Existing workspace registrations and session membership are retained.

Starting a verified developer pack with its per-launch grant creates or reopens `instances/<id>/dev-extensions` on a Host filesystem with POSIX ownership and permissions. The `0700` key directory holds only the instance's `0600` `ed25519-private.pem`. The public PEM, snapshot store, and paths reserved for the revocation log and checkpoint sit outside the key directory and all Session workspaces. `verify` is read-only. If startup reports `UNSAFE_DEV_EXTENSION_STORAGE`, stop and check the directory ownership, permissions, and key pairing before retrying. Restore the trusted files from a private backup if necessary.

The proxy denies images unless `visionModels` lists the exact model and `rates` includes its image-capable tariff. For optional map review, configure `semanticQa` in `policy.json` with `allowImageEgress: true`, an approved `model`, positive integer limits `maxDimension`, `maxPixels`, `maxPngBytes`, `maxOutputTokens`, `maxCostNanoUsd` and optional `timeoutMs` (1000–600000, default 30000). The launcher passes the model's full reservation and policy to the Host. Restart the launcher after changes.

Set `rates` by model with positive integer `context` (provider upper bound on combined tokens), `input` and `output` (billionths of the chosen currency per token). New workbenches default to `deepseek-flash` if it has a rate, otherwise to the first model in `rates`. Count cached tokens at the input rate. Set `budgetCap` in the same integer currency units or omit it for uncapped accounting. The ledger reserves the full context at the higher rate. Configure conservative bounds. The default `concurrency` is four and `minBytes` is 1 GiB.

`list.usage.offlinePricing` supplies the versioned USD estimates for `deepseek-flash` and `deepseek-v4-pro`. The desktop prefills those estimates and saves the reviewed numbers in `policy.json`. To override an estimate or use an unlisted model, supply all three rate fields for that model. Requests require a saved tariff for the exact model ID. Updating the offline table leaves saved rates and existing charges intact.

To enable host `web_search`, save operator-confirmed `policy.webSearch` in `policy.json` or in the initial `configure` request. Set `model` to an exact ID in `rates`, `maxUses` to a positive integer per-request search limit, and `unitPriceNanoUsd` to the confirmed positive integer price per search in billionths of a US dollar. The offline tariff table supplies token prices only. Restart the launcher after editing the policy.

Search requests can run concurrently within `concurrency` and any configured `budgetCap`. Before dispatch, the ledger atomically reserves each request’s worst-case token cost plus its permitted search count multiplied by the confirmed unit price. The proxy strictly validates `server_tool_use.web_search_requests` in JSON and server-sent events (SSE) and releases the search response only after settlement.

Structured refusals in HTTP or SSE errors return `MODEL_REFUSED` without automatic retry, even on upstream HTTP 429 or 500. Other unverified search usage fails with HTTP 502 `SEARCH_USAGE_UNKNOWN`. A pending charge outside the live request set retains its full reservation. Unclassified and legacy charges block new requests with HTTP 503 `SEARCH_USAGE_PENDING` across restarts. Verified cap-bounded charges block only new searches. See [offline search reconciliation](../../../docs/gis/operations.md#reconcile-search-usage) for the exclusive commands and billing evidence requirements.

In `policy.json` or first-run `configure`, `probeTimeoutMs` limits the live probe and its single-use grant to 30000 ms by default. `startupTimeoutMs` limits the wait for DSH readiness to 60000 ms by default. Both accept integers from 1000 through 600000 ms. Invalid values raise `INVALID_TIMEOUT`.

Use service `gis-launcher-core`, account `deepseek` with libsecret or macOS Keychain. On Windows, sign in interactively and store the key as the generic Credential Manager entry `gis-launcher-core/deepseek`. Doctor checks that the launcher can read a valid entry. If you used a legacy DPAPI XML file, re-enter the key in Credential Manager. The launcher does not import XML. A failed lookup blocks forwarding. On Linux, `--authorize-memory` explicitly allows this process to read `DEEPSEEK_API_KEY` from the host-configured local env file in memory without exposing it to child containers. For a shared configuration with `API_KEY`, the configured `API_MODEL` must match the request and `API_BASE_URL` must resolve to `https://api.deepseek.com/`. Never mount the launcher root or its `host` directory in compute containers.

The Web Host sends images inline with a 20 MiB encoded image limit and a 32 MiB proxy request limit. The proxy echoes the validated `x-request-id` on the loopback response. The private `requests` rows store the request ID, business session ID when available, inline image count and aggregate Base64 byte count. Compaction and one-time requests omit the session ID. Correlation headers stay on the host, and the ledger stores neither message bodies nor credentials.

Set `GIS_RESOURCE_BROKER_DB` to a shared private SQLite path on the Host to use the same reservations across launched GIS instances. The launcher forwards that configuration to the Web Host and its GIS workers.

## Dev Note

For [offline integration](tests/w2.integration.mjs), point `GIS_TEST_PACKS` at a freshly built `balanced` directory. The test creates the test launcher, signs the release and installs it in private storage.

## Model Experience

### Pack selection

#### What the model sees

The selected GIS overlay determines the tools and context. The proxy accepts DSH `/v1/messages` requests with one request ID and a session Bearer token. For single requests the host can issue a single-use token with a lifetime in milliseconds. The proxy consumes it on admission, including malformed requests.

#### Token effect

The launcher adds no prompt. The ledger counts provider input, cache reads and writes, and output. Each SSE update replaces only the token counters it reports. The final search update must confirm the cumulative search count.

#### KV Cache effect

Changing pack composition can change the request prefix.

## Known Limitations and Deferred Work

- On Windows the trusted Python helper checks ownership and private ACLs on open handles. Unverified access fails with `WINDOWS_PRIVATE_PERMISSION_UNVERIFIED`. SQLite requires NTFS and a protected, owner-only parent DACL with explicit grants that children inherit. The helper pins the database, WAL and SHM through close. During the switch to WAL it holds a verified rollback journal that SQLite can delete, then checks any surviving journal.
- Only the fixed DeepSeek Messages endpoint over public IPv4 is enabled. The launcher has no Files API or automatic reconciliation. Inspect pending requests against provider records before manual settlement. Preserve the database and WAL together after a fault.
- Check the instance log under `instances/<id>/logs` for cleanup failures. It stores lifecycle metadata only. OCI recovery recognizes task mounts inside that workspace. Verify native keyrings, engines and process teardown on each target OS before deployment.
