---
description: "Trial local GIS extensions offline, approve and sign exact candidates, manage active snapshots, and pin immutable data assets."
---

# Creation Mode and Extension Management

English | [中文](creation-mode.zh.md)

Use Creation Mode to trial a Python operator, custom codec, or QGIS Processing artifact in an isolated developer instance. Approve and sign the reviewed candidate, discover it in a fresh session, and manage or revoke its active snapshot. Pin styles and rule data separately for reproducible runs.

![Extension authoring, trial, review, and publication in the GIS workbench](../assets/showcase/extension-creation-loop.webp)

**Reading map**

- [Isolated development instance and signing keys](#isolated-dev-keys)
- [Authoring and testing three extension types](#author-and-trial-extensions)
- [Single-use approval, signing, and discovery](#approve-and-activate-extensions)
- [GIS content center](#gis-content-center)
- [Extension lifecycle and lock-scoped revocation](#lifecycle-and-revocation)
- [Immutable data asset pinning](#pin-hot-plug-assets)
- [Troubleshooting](#recover-from-common-errors)
- [Security and runtime boundaries](#honest-boundaries-and-advanced-tips)

<a id="isolated-dev-keys"></a>

## Isolated development instance and signing keys

1. Use a trusted developer release staged with `--include-dev`. Select `gis-pack-geoai-dev.dspack` directly and grant `--authorize-geoai-dev` separately for verification and startup. The developer pack and `gis-pack-workbench-all.dspack` are mutually exclusive even with this grant. Add `gis-pack-qgis.dspack` for QGIS scripts and models. [Integrated pack selection](operations.md#activate-domain-tools)
2. When producing the publisher-signed developer release, use materialized staging with `--include-dev` on both staging commands. Rebuild and restage if the signer reports a runtime mismatch. [Publisher signing](operations.md#sign-a-release)
3. Start the authorized developer instance with verified private storage. The host creates or reopens an instance-isolated key directory with exactly one Ed25519 private key. On POSIX hosts the directory and key use `0700` and `0600` respectively. The public key, snapshot store, revocation log, and checkpoint sit outside the key directory and the session workspaces. The same trust configuration covers plugin activation, custom codecs, and optional QGIS Processing. [Developer storage policy](../../packages/gis/launcher-core/README.md#host-policy)

Windows uses handle-pinned NTFS ownership and ACL checks for private storage and refuses access with `WINDOWS_PRIVATE_PERMISSION_UNVERIFIED` when it cannot verify permissions. [Platform verification matrix](operations.md#platform-maturity)

Publisher releases, developer-test integrated packs, and locally signed extensions are three trust domains with separate Ed25519 keys. Test keys are for test releases only. Executable extensions require their own trial and approval. Immutable styles and rule data have a separate asset pin. [Asset pinning](#pin-hot-plug-assets)

<a id="author-and-trial-extensions"></a>

## Authoring and testing three extension types

1. Use `gis_extension_author` to stage one Python operator, custom codec, or QGIS Processing script/model. Supply a small approved sample and declare expected ranges, retained features, or output geometries. For a QGIS trial, configure the isolated OCI worker with `GIS_SANDBOX_MODE=L1_OCI` and the host-approved executable digest in `GIS_QGIS_PROCESSING_SHA256`. [Offline trial requirements](../../packages/gis/agent-plugin-creation/README.md#offline-extension-trials)
2. The host runs a static audit and isolated offline trial on the exact candidate. Inspect the receipt for the declared ranges, retention, or buffer and centroid outputs. The original receipt binds the sample, candidate payload, audit, execution, and independent readback. Keep it with the candidate for approval. The host removes private trial staging on exit.
3. For a recoverable error, the host permits at most 1 self-repair in the same turn for the same extension ID and kind when the diagnostics return `selfRepair: 'once'`. Stop immediately on cleanup, trust, revocation, or security failures, or if the audit was truncated. A terminal refusal exhausts the turn's repair budget.

<a id="approve-and-activate-extensions"></a>

## Single-use approval, signing, and discovery

1. Check the bound card and select **Allow once**. The approval binds the host OS reviewer identity, session, open turn, call, action, exact candidate digest, selected snapshot, and signing key fingerprint. A rejected, cancelled, or consumed approval cannot authorize signing.
2. The host consumes the approval once and rechecks authorization, the original trial receipt, descriptor, payload digests, and key pins. It signs locally and mounts the active snapshot only if the expected selection still matches. Verify that the mounted snapshot matches the locally signed revision and reviewed trial receipt.
3. Open a fresh session on the same instance and use `gis_discover_capabilities` to find the active installation without supplying snapshot hints. Run Python operators with `gis_extension_run_operator`, passing the approved `extension_id` and `snapshot_id`. Run custom codecs with `gis_format_decode`, using `codec_extension_id` and the approved `snapshot_id`. Run QGIS scripts and models with `gis_ext_qgis_processing.run`, passing the approved `extension_id` and `snapshot_id` and selecting `qgis_script` or `qgis_model` as `algorithmId`. Reopen the outputs independently. [Extension architecture](../../packages/gis/agent-plugin-creation/README.md)

> Find the local GIS extension that was just installed in the workbench and run it on `data/sichuan-stations.csv`. Save the summary JSON to a new output directory and report the counts by station kind.

**Readback.** Confirm that the fresh session discovers the mounted snapshot. Compare the station counts per class with counts from an independent OGR reader.

![Local Python extension trial, publication status, and snapshot hashes](../assets/manual/extension-creation-publish.png)

### Signed QGIS scripts and models

After approval, signing, and mounting, pin the active script and `.model3` snapshots in the configured offline environment. Review all four workflow approval digests before running. Run the 100 m buffer script and centroid model on the original Minjiang sub-basins. Write separate GeoPackages and independently reopen and count the geometries. [Workflow approval basics](operations.md#use-the-workbench-and-review-approvals)

> Run the approved 100 m buffer script and center-point model on the original Minjiang sub-basins. Save the two outputs separately and report their feature counts.

Check that each input produces a valid buffer polygon and a corresponding centroid point.

![Approved QGIS script and model outputs for Minjiang sub-basins](../assets/manual/qgis-custom-processing.png)

<a id="gis-content-center"></a>

## GIS content center

In the Web workbench or the workbench opened by the Desktop Launcher, open **Content center** in the right sidebar or select the session topbar status pill. The pill shows the pack revision and the count of capability tiers Doctor reports as degraded or blocked.

Browse all 20 `.dspack` bundles and 5 agent presets alongside built-in capabilities. Search by task, domain, or tool, then filter by mount status and health. Open details for member packs, tools, prerequisites, effect timing, and Launcher switch guidance. The catalog shows deployment and session observations. Readiness remains `unknown` until Doctor has an observation. Use the corresponding control to choose a preset, activate tools, or switch a pack. [Selection and effect timing](operations.md#activate-domain-tools)

Use the session inventory to review assets, skills, extensions, connectors, and grants. Installed, ready, enabled, mounted, and revoked are separate states. In LiveShare, only the session owner can access Content center. [Content center reference](../../packages/gis/content-center/README.md)

<a id="lifecycle-and-revocation"></a>

## Extension lifecycle and lock-scoped revocation

In **Content center** → **Self-authored dev extensions**, select an action and preview its name, extension ID, and expected snapshot. The panel flags conflicts before you add the draft. Send or clear existing text and attachments, or wait for the current request to finish. Select **Add draft to chat**, then review and send the request so the agent can call `gis_extension_manage`. Each change requires its own single-use approval and the current `snapshot_id` as `expectedSnapshotId`.

| Action | Effect |
| --- | --- |
| `status` | Inspect the selected signed snapshot, including whether it is disabled or revoked. |
| `setEnabled` | Enable or disable the selected snapshot. Enabling requires a valid, unrevoked snapshot. |
| `rollback` | Restore a verified predecessor from the selection history while preserving enablement. |
| `revoke` | Under the active-selection writer lock, verify `expectedSnapshotId`, recheck authorization, and append an irreversible revocation for that exact snapshot. |
| `uninstall` | `uninstall(id, expectedSnapshotId)` checks the selected snapshot under the same lock and removes the selection and its rollback pointers. Published snapshots and revocation records remain available for audit. |

For a zero-write check after revocation, record the selected ID and revocation receipt. Retry the same operator on the same input with a fresh output destination. Verify that it returns `EXTENSION_REVOKED` and that inspection of the destination confirms no files were written. Use a replacement snapshot only after reviewing and approving it.

<a id="pin-hot-plug-assets"></a>

## Immutable data asset pinning

Pin approved styles and rule data to an immutable snapshot so later runs resolve the same asset version by digest. Check the asset digest on the workflow approval card. File access, tool execution, and workflow runs each require their own authorization. Executable payloads require separate authoring, trial, and signing approval. [Pinned asset readback](../../packages/gis/asset-registry/README.md#read-a-pinned-snapshot)

<a id="recover-from-common-errors"></a>

## Troubleshooting

| Symptom or code | Cause | Recovery |
| --- | --- | --- |
| `DEVELOPER_GRANT_REQUIRED` | Verification or startup lacks a fresh developer grant. | Stage with `--include-dev` and grant `--authorize-geoai-dev` separately for verification and startup. |
| `EXTENSION_NOT_ACTIVE` | The requested signed snapshot is disabled or is no longer selected. | Inspect `status` and select or enable an approved active snapshot. |
| `EXTENSION_REVOKED` | The snapshot or signer was revoked. | Stop using that snapshot, confirm no output was written by the refused call, and approve a replacement. |
| Missing store root or `unknown` discovery | The instance's configured extension store cannot be resolved. | Restore the trusted store root and verify configuration. A missing store never triggers authoring. |
| `INVALID_ACTIVE` after a selection change | `expectedSnapshotId` differs from the current selection. | Recheck `status` and request a fresh approval for the current snapshot before retrying. |
| `EXTENSION_SNAPSHOT_INVALID` | The pinned snapshot or signed payload fails verification. | Restore the complete approved snapshot and verify its files before executing. |
| `UNSAFE_DEV_EXTENSION_STORAGE`, `KEY_INVALID`, `INVALID_PAYLOAD`, or `REVOCATION_INVALID` | The reported developer store, signing key, snapshot payload, or revocation record failed verification. | Check the expected owner UID and permissions, including the `0700` key directory and `0600` private key. Use real files and directories and verify the key pair when repairing key storage. Restore trusted files from a private backup if needed. |
| `WINDOWS_PRIVATE_PERMISSION_UNVERIFIED` | The private permission check could not establish private access on Windows. | Check that the private storage is on NTFS and that the Launcher can verify its ownership and ACLs. |
| Offline trial failed | The candidate, sample, or configured runtime failed audit, execution, or readback. | Read the trial diagnostics and correct the specific failure. Use at most the allowed same-turn repair for a recoverable error. Stop on cleanup, trust, revocation, security, or audit truncation. |
| A GDAL/OGR recipe requires a GeoPackage | The source is GeoJSON. | If authorized, run `gis_io_convert.batch` with `vector_geojson_to_gpkg` for a single-layer input with explicit WGS84. Otherwise, provide a pre-converted GeoPackage in the Session workspace. Use its workspace-relative path and exact layer name. |
| `map.produce_cartography` reports a worker failure | The host returns validated `code`, `phase` and `reason` values from a fixed set and suppresses raw worker output, including stack traces. | Follow the reported guidance. For `PROCESS_FAILED` at `execute` with reason `FAILED`, check the QGIS runtime and memory grant. Reduce page dimensions or DPI for large exports. |
| `APPROVAL_REJECTED` with `denial.reason: policy-never` | The policy refused to open an approval prompt. | Stop retrying. Wait for the user to switch to `workspace-write / ask`, then request one-time approval. |
| `PUBLICATION_UNKNOWN` | The result of publication is uncertain. | Stop and reconcile the active selection and revocation checkpoint before requesting another change. |

<a id="honest-boundaries-and-advanced-tips"></a>

## Security and runtime boundaries

Trials run offline on approved inputs with isolated output. Trial staging has no access to permanent signing keys and cannot change the active selection. Keep permanent keys, trust records, and raw approval proofs under host control. Free-form GPU scripts are prohibited. Verify production results independently beyond the small trial sample.

To deliver a verified `map.produce_cartography` print layout, use `gis.delivery.export` in the same Session. Pass the completed producer call ID, the exact Session-relative `layout.png` path and a new ZIP path in `single-v1` mode. This mode packages one layout. The exporter checks the original `production.json` against the receipt and verifies the sibling PNG's size, SHA-256 and signature. The ZIP contains `map/map.png` and the delivery manifest. [Delivery export](../../packages/gis/delivery-export/README.md)

See [workbench setup and runtime limits](operations.md#boundaries-and-advanced-tips), [DAG approvals](workflows.md#use-the-workbench-and-confirm-the-run), and [QGIS catalog recipes](domain-recipes.md#qgis-catalog-recipes) for built-in Processing steps.
