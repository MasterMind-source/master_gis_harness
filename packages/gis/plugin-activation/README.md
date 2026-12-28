---
description: "GIS bundle selection, Session tool admission, and approved operator execution for the current DSH profile."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-plugin-activation

English | [中文](README.zh.md)

## Summary

Preview GIS bundle selections, manage Session tool admission, and run approved operators from the current DSH profile.

## Table of Contents

- [Usage](#usage)
- [Profile preview](#profile-preview)
- [Session tool admission](#session-tool-admission)
- [Profile mutation and recovery](#profile-mutation-and-recovery)
- [Approved operators](#approved-operators)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

Enable the default-disabled `gis-plugin-activation` entry in a trusted DSH Host profile to expose `ctx.gisPluginActivation`. The service reads native PluginManager bundle inventory, Loader state and the current profile.

## Profile preview

Give the service a version 1 operator-owned mapping of at most 128 logical GIS IDs and a mapping revision. Each entry has `id`, `binding`, `requires`, `optional` and `readiness`. Use an exact `{ bundle, rowId, moduleName }` binding approved for that profile, or `null` for a logical entry awaiting an implementation. Readiness is one of `not-required`, `ready`, `unavailable` and `unknown`. The mapping provides readiness as data.

Call `readActivationStatus({ kind: 'profile', id: profileName }, signal)` for the active profile. It returns the mapping digest, an instance-bound snapshot ID, selected bundles, startup composition and observed Loader phases as distinct fields. A missing Loader observation is reported as `null`.

Pass the returned ID to `previewActivation({ scope, expectedSnapshot, enable, disable }, signal)`, where the two lists contain distinct logical IDs and at least one list is nonempty. It re-reads the profile and rejects a stale ID. Required dependencies appear in dependency-first order. Unavailable optional dependencies produce warnings. A blocker suppresses all suggested changes. Disable previews preserve dependencies of retained mapped entries. Proposed changes cover only unprotected bundles with one matching declared row, no overrides and no observed collision with another layer.

The result gives advisory profile-level bundle selections and counts live sessions in that profile. These lists do not alter the order of native bundle layers. The result reports restart required when the Host provides no HMR service. When HMR is present, its effect on the preview remains unknown.

A duplicate bundle name or Loader entry identity makes the inventory ambiguous. Status and preview requests return `HOST_UNAVAILABLE` before proposing or applying any selection. Refresh the Host inventory before retrying.

## Session tool admission

For a nonempty selection, the Host can pass a synchronous `canCommit` check to `stage`. The mount runs it after all registrations are ready. A refusal releases the new registrations and keeps the previous selection.

The trusted Host can use `serviceFor` to resolve `gisViewerDelivery` or `gisGeoaiReview` while the owning Agent’s tool and dependencies remain admitted. A GeoAI CPU request still requires the reviewer’s one-use grant for the exact script, input digests and sandbox settings. Revocation closes the service lookup immediately, even while earlier calls drain.

When loaded on demand, `gis-map-production` uses the Host’s `gisMapSemanticQa` service if present. Otherwise it registers a private provider for the lifetime of that mount. Neither provider is exposed through `serviceFor`.

Call `gateSessionTool(agent, name)` for each Agent that needs confirmation-based access to an existing unconditional global tool. The handle starts revoked. `confirm(signal)` admits future steps, `revoke()` invalidates pending calls, and `restore()` restores inherited access. A second confirmation invalidates the prior registration. Native scope ownership binds the admission to the Agent.

`workflowAdmission(agent, pluginId, name, toolSet, signal)` checks the mapped canonical owner and existing Session admission. A bundle binding also requires a selected, started bundle and an active Loader entry. The returned function rechecks the Session, route revision and registration identity before dispatch. Stop on `undefined` or a failed recheck. The check leaves revoked grants in place. The service recognizes only wrappers it confirmed itself. A standalone caller’s private map cannot grant workflow access.

The Node.js diagnostic channel `dsh.gis.coldstart` reports `activation` for confirmation and `first_call` for the first tool execution after that confirmation.

## Profile mutation and recovery

Pass a freshly confirmed single-operation intent to `applyProfileSelection`. The receipt records the PluginManager outcome and configuration digests before and after dispatch. Pass the original receipt to `compensateProfileSelection` to request the inverse through PluginManager. It rejects observed drift and requires the original ordered selection to be reproducible. For drift, unknown outcomes or a failed inverse, call `readProfileRecoveryState` and reconcile the profile manifest and patch against the recorded intent before restarting the Profile.

## Approved operators

Set `extensions.storeRoot` and `extensions.publicKeyPath` in the Host configuration, or set `GIS_EXTENSION_STORE_ROOT` and `GIS_EXTENSION_PUBLIC_KEY_PATH`. Use absolute paths and place the trusted Ed25519 public PEM outside the store. The configured service registers `gis_extension_run_operator`. Optional `extensions.maxInputBytes`, `extensions.maxOutputBytes`, and `extensions.timeoutMs` default to 512 MiB, 16 MiB, and 120 seconds.

Set `extensions.trustDomain` or `GIS_EXTENSION_TRUST_DOMAIN` to the expected signing domain. It defaults to `local-authoring`. For `release` and `dev-test`, also set `extensions.revocationPublicKeyPath` or `GIS_EXTENSION_REVOCATION_PUBLIC_KEY_PATH` to the independently pinned revocation authority PEM outside the store. Local stores default to the configured signing public key for revocation verification. Provision the signed v2 log at `<storeRoot>.revocations.jsonl` and protect its `.checkpoint` and `.floor` siblings. Preserve existing revocations when migrating a legacy log and reissue domainless snapshots before enabling them.

Pass an `extension_id` or a unique operator `capability_tag`. Call `ctx.gisPluginActivation.listApprovedExtensions({ kind: 'operator', capability })` to obtain the signed descriptor and manifest digest. Supply the returned `snapshot_id` and optional `expected_manifest_sha256` to pin the enabled version. Every execution rechecks the enabled selection, signing domain, signature and revocation state. An older pin requires a newly approved selection if the enabled version has changed. Approval resumption checks the exact signed digest and revocation state. Historical inspection returns frozen evidence and records whether the snapshot has been revoked.

Use `approvedExtensionsConfigured` to distinguish a configured store from an absent one. Listing reads the enabled selection on every call and rejects a failed snapshot or revocation verification. A readable, searchable store with no `active.json` returns an empty inventory. A missing or inaccessible store directory fails verification. The Host receives signed descriptors whose manifest text remains untrusted. Concurrent reads are independent. Plugin disposal cancels and drains outstanding reads.

`params` is a JSON object checked against the descriptor schema. `inputs` maps sandbox filenames to Session-relative file paths. The selected snapshot runs offline using its signed CPU or scientific image profile. Pass `output_dir` to publish the verified artifacts and `result.json` atomically to a new Session-relative directory whose parent exists. Without a destination, the result includes the value and verified file metadata, and sandbox cleanup discards the scratch files.

The receipt identifies the exact snapshot and manifest, the image and sandbox backend, and the verified artifact sizes and digests. A verification or schema refusal stops execution or publication at the failed check. If the sandbox reports an unknown publication outcome, inspect the destination before retrying.

## Dev Note

None.

## Model Experience

### Host preview

#### What the model sees

`@deepseek-ai/dsh-gis-plugin-activation` serves trusted host callers directly. It adds no model messages.

#### Token effect

The service adds no tokens on its own.

#### KV Cache effect

Host reads leave the model request prefix unchanged.

### Approved operator tool

#### What the model sees

Configured profiles advertise `gis_extension_run_operator`. A call returns the canonical JSON receipt as text.

#### Token effect

The schema adds prompt tokens. Each result adds the operator value and receipt metadata to the conversation.

#### KV Cache effect

The registered tool schema stays fixed when the active snapshot changes.

## Known Limitations and Deferred Work

- Profile writes use the native manager. Serialize external Profile edits and GIS activation requests because the native manager provides no compare-and-swap. Multi-operation plans remain advisory. The operator owns mapping completeness and readiness.

Path A captures the active host route revision at confirmation for a mapped tool. A route change invalidates that admission and its prepared calls.
