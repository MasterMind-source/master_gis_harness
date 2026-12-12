---
description: "Read-only GIS bundle selection previews for the current DSH profile."
kind: "package-reference"
---

# @deepseek-ai/dsh-gis-plugin-activation

English | [中文](README.zh.md)

Enable the default-disabled `gis-plugin-activation` entry in a trusted DSH Host profile to expose `ctx.gisPluginActivation`. The service reads native PluginManager bundle inventory, Loader state and the current profile. It has no GIS plugin dependencies.

## Profile preview

Give the service a version 1 operator-owned mapping of at most 128 logical GIS IDs and a mapping revision. Each entry has `id`, `binding`, `requires`, `optional` and `readiness`. Use an exact `{ bundle, rowId, moduleName }` binding approved for that profile, or `null` for a logical entry awaiting an implementation. Readiness is one of `not-required`, `ready`, `unavailable` and `unknown`. The mapping provides readiness as data.

Call `readActivationStatus({ kind: 'profile', id: profileName }, signal)` for the active profile. It returns the mapping digest, an instance-bound snapshot ID, selected bundles, startup composition and observed Loader phases as distinct fields. A missing Loader observation is reported as `null`.

Pass the returned ID to `previewActivation({ scope, expectedSnapshot, enable, disable }, signal)`, where the two lists contain distinct logical IDs and at least one list is nonempty. It re-reads the profile and rejects a stale ID. Required dependencies appear in dependency-first order. Unavailable optional dependencies produce warnings. A blocker suppresses all suggested changes. Disable previews preserve dependencies of retained mapped entries. Proposed changes cover only unprotected bundles with one matching declared row, no overrides and no observed collision with another layer.

The result gives advisory profile-level bundle selections and counts live sessions in that profile. These lists do not alter the order of native bundle layers. The result reports restart required when the Host provides no HMR service. When HMR is present, its effect on the preview remains unknown.

## Model Experience

### Host preview

#### What the model sees

None. Trusted Host callers access the service directly.

#### Token effect

None.

#### KV Cache effect

None.

## Known Limitations and Deferred Work

This release covers preview and readback. Actual selection changes, installation, multi-row and override-aware planning, live HMR verification, Session-level activation and Session tool visibility checks are deferred. The operator is responsible for the completeness of mapping dependencies and readiness evidence.
