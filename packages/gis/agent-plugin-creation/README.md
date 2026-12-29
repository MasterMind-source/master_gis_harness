---
description: "Assess existing GIS tools, trial new extensions offline, and sign and activate them after human approval."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-agent-plugin-creation

English | [中文](README.zh.md)

## Summary

Assess existing GIS tools, trial new extensions offline, and sign and activate them after human approval.

## Table of Contents

- [Usage](#usage)
- [Review a capability](#review-a-capability)
- [Manage extension releases](#manage-extension-releases)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The Host can review existing capabilities and manage verified extension releases.

A trusted Host consumer can evaluate whether an existing GIS tool fits a request or produce a versioned specification for review. The optional bundle starts disabled. It uses the native Agent and Tool services.

## Review a capability

Call `ctx.gisAgentPluginCreation.propose(agent, toolSet, brief, review, signal)` with the actual live Agent and the native admission for its current step. The version 1 brief names a capability and optional candidate. The trusted Host supplies a version 1 review for that Session and capability, with scoped search evidence, reviewed capability observations and known identifiers already in use. Evidence has an ID, kind and SHA-256. The caller checks authenticity and authorization before supplying it.

The service returns `REUSE_RECOMMENDED` when an observed suitable tool remains admitted with the reviewed native declaration hash. Calculate that hash with `creationToolSchemaSha256`. A suitable but unavailable tool or unknown fit yields `BLOCKED`. A request for a new specification needs reviewed scoped coverage and a search evidence reference.

A reviewable candidate supplies a proposed ID, an unused Tool name, bounded object-rooted input and output Schema JSON, coordinate and NoData policy, unit, licence evidence, resource ceilings, dependencies and QC checks. Schemas use the native DSH subset. The brief includes source-integrity, negative-case and result-readback checks. GIS plugin dependencies and collisions block the proposal. A successful specification records read-only source access, exclusive output intent and a required receipt. Its status is `REVIEW_REQUIRED`.

## Manage extension releases

Only the authorized developer workbench binds `gisExtensionAuthoring`. The launcher supplies `devExtensions` with the private root, signing directory, pinned fingerprint, revocation log and checkpoint paths, and the public `extensions` settings shared by execution and discovery. See the [Host configuration reference](../../../docs/config-catalog.md#deepseek-aidsh-gis-agent-plugin-creation). Missing settings leave the tools unavailable. The single-user Host identifies the reviewer by its OS user ID after verifying ownership and permissions. Sharing that account prevents individual attribution.

`gis_extension_author` stages one candidate outside the workspace, runs an offline trial and requests permission to sign and enable it. Each approval binds the reviewer, Session, open turn, call, action and exact candidate or selection. Only `allowed-once` permits a change. The Host consumes the live proof once and rechecks authorization, receipt, descriptor, payload and key pins before signing, publishing and switching. Cancellation, unloading, rejection and the Host deadline release the stage. A terminal authoring refusal exhausts the current turn’s repair budget. The optional Host setting `authoringTimeoutMs` defaults to 180000 and accepts 1–300000 ms. Processing trials require the Host executable digest in `GIS_QGIS_PROCESSING_SHA256`.

If the tool reports `APPROVAL_REJECTED` with `denial.reason: policy-never`, stop retrying. Wait for the user to switch to `workspace-write / ask` before requesting one-time approval. The tool includes English and Chinese guidance.

Use `gis_extension_manage` with `status` to inspect the selected signed snapshot, including disabled or revoked selections. For `setEnabled`, `rollback`, `revoke` or `uninstall`, supply its `snapshot_id` as `expectedSnapshotId`. The Host checks the selection under the writer lock and appends revocations there. Revocation permanently blocks that snapshot. New Sessions can discover a successful `published` installation. An `inactive` result leaves a published snapshot without switching the selection. On `PUBLICATION_UNKNOWN`, stop and reconcile the selection and revocation checkpoint before another change. A simultaneous cleanup failure keeps that status and reports `cleanupFailed: true`.

After the candidate passes `runExtensionTrial`, authenticate the reviewer in the Host. Call `confirmAndMountExtension` with the original receipt, the candidate payload, and a decision containing `confirmed: true`, a non-empty `approvedBy`, and an optional `approvalNote`. The Host checks the files again and signs with the local Ed25519 key. The selection takes effect on the next resolution. Set `enabled: false` to select the snapshot disabled.

Use `setEnabled(id, enabled)` on `ExtensionSnapshotStore` to toggle a selection. Use `rollback(id)` to restore its immediate predecessor or `rollback(id, snapshotId)` for a specific snapshot from its history. Rollback verifies the target signature and files, preserves enablement, and removes the restored and newer entries from history. Use `uninstall(id, expectedSnapshotId)` to remove the selection and its rollback history. Supply the current `snapshot_id`. The store rejects a missing or stale pin with `INVALID_ACTIVE` and checks the selection under the writer lock. Previously pinned snapshots remain readable by ID.

Use `exportExtensionBundle` to export a verified snapshot to a new directory containing `manifest.json`, `signature.json`, `payload/`, and `public_key.pem`. The signature records the exporter's public key fingerprint. Export uses public data only.

Supply sample parameters and inputs to `importExternalExtensionBundle` and present `trial` and `bundleIdentity` for human review through `requestApproval`. The Host verifies the file inventory and any supplied signature, then runs contract validation, a Python AST audit, and a real offline trial from private staging. A passing trial and explicit confirmation authorize a new local signature and selection. Unsigned imports omit both the signature and public key files. The new approval records the source snapshot ID, manifest digest, and any verified signer fingerprint for review. Supply the domain and independent revocation log in `sourceTrust` for publisher and test imports. The Host rechecks the original signature and current source revocations on approval resume and before signing, publishing and selecting.

## Dev Note

After independent authorization, call `ctx.gisAgentPluginCreation.scaffold(agent, toolSet, brief, review, authorizedRevision, signal)` to recheck admission and the approved revision. The Host can also supply its approved `canonicalId` and `reviewDigest` directly to `scaffoldPlugin`. The private `gis-candidate-*` package contains a manifest and a fixed fingerprint worker. `trialPlugin(files)` checks the declared sandbox I/O without loading the worker. `auditPlugin(files)` binds the trial and policy findings to the exact UTF-8 file tree. Each step returns a Host-only `gis.receipt.v2`.

Provision a single-writer log with `RevocationStore.initialize(path, authorityPublicKey)` in a private directory. Pin the returned checkpoint separately. Open `new RevocationStore(path, authorityPublicKey, checkpoint)` and use caller-owned Ed25519 key objects. `signPlugin(files, audit, releaseId, privateKey, store)` rechecks the passing audit. Pass the enabled selection from the Host to `verifyPlugin(release, pinnedPublicKey, store, { mode: 'execution', activeSnapshotId })` immediately before each use and pass only the returned immutable files to the sandbox.

Call `store.revoke({ by, value }, authorityPrivateKey)` for a `trustDomain`, `snapshotId`, `pluginDigest`, `keyFingerprint` or `releaseId`. Persist the new checkpoint separately. Stale readers, missing records, invalid signatures and revoked releases block verification. Stop after an I/O failure and reconcile the log with the trusted checkpoint before reopening. Protect `.gis-revocation-pins` in the log parent independently and preserve its latest contents across log restores.

### Offline extension trials

Call `await runExtensionTrial({ source, descriptor, params, inputs, signal })` or `await trialPlugin(request)` with an unsigned `ExtensionCandidate` without approval or snapshot ID. The Host selects the payload directory and optional sample files as a name-to-string-or-Buffer map. The descriptor's `schema` validates parameters and optional `contract.output_schema` validates the returned value. Both use the DSH object schema subset. The legacy `trialPlugin(files)` template preflight cannot authorize an extension.

`auditExtension(source, descriptor, signal)` validates the candidate and scans every Python source with the isolated Host Python AST parser. Invalid metadata or unsafe files reject. `StaticAuditResult.findings` reports rule, severity, relative file, one-based line and detail for up to 128 findings. Security findings and truncated audit reports require a stop. Cancellation terminates the Python audit before the Host removes its private copy. Trials repeat the audit on a measured private copy before signing that copy with a fresh in-memory Ed25519 key. The runner verifies the signature and mounts only the payload read-only at `/extension`. Linux defaults to offline bwrap for `cpu`. The `sci` profile requires the pinned local `gis-oci-sci:v9` image with networking disabled.

For a surveying text codec, supply one sample in `inputs` and pass `decode: { format: 'survey', crs: 'EPSG:3857' }`. The format must match a capability tag. The CRS is optional. The Host sets `decode.input_path` and `inputs.source` to the same sandbox path and rejects caller-supplied input paths. The limits are 16 MiB for `max_decompressed_bytes` and 65,536 for `max_chunks`. Omitting `decode` preserves the original sample names.

For [QGIS Processing extensions](../ext-qgis-processing/README.md), enable the optional QGIS package, set `GIS_SANDBOX_MODE=L1_OCI` and supply only the bytes in `inputs['source.gpkg']`. Pass `layer` and the Host pins `executable`, `executableSha256` and `backendVersion` in `qgis`. Set `params.DISTANCE` for scripts or pass an empty parameter object for models. The trial retains the OGR verification result in `readback.result.value`.

For generic Python operators and codecs, use `extensionWorker` with a pinned snapshot and pass `extensionInvocation(descriptor, params, names)` to `job.run`. The Python module defines one undecorated synchronous function named by `entrypoint.callable`. Its sole argument is a dictionary with `protocol` set to `gis.extension.invoke.v1`, `kind`, `params`, `inputs` mapping names to absolute paths under `/input`, and `output_dir` set to `/output`. Return `{"value":{"total":42},"files":["total.txt"]}` after writing the named files, or use an empty file list for JSON alone. The worker reserves `result.json`. Call `readExtensionResult(job, outputs, descriptor)` before cleanup to verify the JSON, exact file list and independently reopened bytes.

Keep the original `TrialReceipt` for `verifyTrialReceipt(trial, descriptor, payload_sha256)` with a fresh payload digest before human confirmation. The `trial_digest` binds metadata, sample, payload, temporary manifest, audit, execution and readback. Serialized receipts require a new trial. Trials remove the private staging on exit and report failed cleanup to the Host. Trials never publish snapshots, change `active.json` or access permanent signing keys.

The dev Host binds `extensionAuthoringSchema` to its authorized tool executor for Python operators, custom text codecs and QGIS Processing artifacts. Use `projectTrialDiagnostics` and `projectAuditDiagnostics` for model-facing results. They use fixed details and bounded candidate-relative locations. Keep the original receipt private. The Host permits one revision in the same turn for the same ID and kind on `selfRepair: 'once'`. Cleanup, trust, revocation and security failures require an immediate stop.

### Local extension snapshots

Provision one pair with `initializeExtensionSigningKey(keyDirectory, storeRoot)` and pin the returned `pem` independently in the Host and runner. The key directory has mode `0700` and contains only `ed25519-private.pem`, a PKCS#8 PEM with mode `0600`. Keep the directory outside the store, source trees, and sandbox mounts. The public PEM is SPKI and its `fingerprint` is the lowercase SHA-256 of the SPKI DER bytes.

The approval records the reviewer, approval time, trial receipt digest, and approved payload digest. Publication remeasures the files so the signature covers the reviewed bytes. The descriptor records the operator or codec kind, capability tags, Python module and callable, schema and contract JSON objects, `cpu` or `sci` image profile, ID, version, and UTC creation time. The Python module must have a matching `.py` file or package `__init__.py` under `payload/`.

Each `snapshots/<snapshot_id>/` contains `payload/`, `manifest.json`, and `signature.json`. The `gis.extension.snapshot.v1` manifest carries `descriptor`, an ordered `files` array of `{path, size_bytes, sha256}`, and `payload_sha256`. Sort paths by UTF-8 bytes. The payload digest is SHA-256 over the file array encoded as compact UTF-8 JSON with sorted object keys, literal Unicode, and no trailing newline. The store derives `snapshot_id` by hashing the canonical JSON object with `descriptor` before the ID is added and `payload_sha256`.

`signature.json` records `algorithm`, `key_fingerprint`, `manifest_sha256`, and a lowercase hex `signature`. Compute the manifest digest and verify Ed25519 over the original `manifest.json` bytes. Compare the signed `snapshot_id` to the requested pin and check every payload file. A runner can verify the original bytes without serializing the descriptor in Python. `verifyExtensionSnapshot(path, pem)` also accepts an independent Host-controlled copy. Payloads admit only regular single-link files and their parent directories. Path segments, environment files, private-key filenames, and recognized private-key encodings are checked during publication and verification.

`active.json` uses `gis.extension.active.v1` and maps extension IDs under `extensions` to `snapshot_id`, `enabled`, and newest-first `previous_snapshot_ids`. `resolveActive` reads the pointer once and returns a verified snapshot for pinning. `verifySnapshot` opens a specific snapshot independently of that pointer.

The POSIX store uses private Host-controlled parents and a same-filesystem staging directory. Keep source and snapshot trees protected from concurrent external writers. Active writes may return `ACTIVE_BUSY`. Retry once the writer has completed. After interruption, remove an abandoned `.active.lock` only after confirming the previous writer has stopped and inspecting `active.json`. After `PUBLICATION_UNKNOWN`, re-read the selection and verify the target before resuming dependent work.

Pass the same `RevocationStore` or `RevocationReader` as `trust.revocations` to snapshot stores that share one Host-owned log. Calls through the shared writer see its committed revocations immediately. After a separate writer appends, call `refreshRevocations()` to verify and adopt the new checkpoint for all stores using that reader. Snapshot operations use their current pin and reject a stale log with `REVOCATION_INVALID`.

## Model Experience

### Host review

#### What the model sees

`@deepseek-ai/dsh-gis-agent-plugin-creation` — The developer workbench exposes `gis_extension_author` and `gis_extension_manage`. Results use `gis.receipt.v2` with bounded diagnostics or selection metadata. Live proofs, reviewer identities and private paths stay in the Host.

#### Token effect

Tool schemas, candidate text and receipt fields consume tokens in developer Sessions.

#### KV Cache effect

Binding or removing the provider changes the tool declaration prefix. Approvals and snapshot changes leave the schemas unchanged.

## Known Limitations and Deferred Work

- Windows private permissions follow Option-1. Access to private signing keys and snapshot storage fails closed with `WINDOWS_PRIVATE_PERMISSION_UNVERIFIED` because the Host cannot establish private ownership and access. Native Windows ACL verification is deferred to the Windows hardware and CI phase.
- The Host owns scoped evidence, authorization, key custody, the latest checkpoint and installation. The 1 MiB log requires a private path and one writer. The template supports only a sandboxed source fingerprint. Static checks cover known patterns. Keep sandbox isolation and review scientific and legal suitability independently.
