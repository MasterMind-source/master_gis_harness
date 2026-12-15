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

## Session tool admission

Call `gateSessionTool(agent, name)` for each Agent that needs confirmation-based access to an existing unconditional global tool. The handle starts revoked. `confirm(signal)` admits future steps, `revoke()` invalidates pending calls, and `restore()` restores inherited access. A second confirmation invalidates the prior registration. Native scope ownership binds the admission to the Agent.

## Profile mutation and recovery

Pass a freshly confirmed single-operation intent to `applyProfileSelection`. The receipt records the PluginManager outcome and configuration digests before and after dispatch. Pass the original receipt to `compensateProfileSelection` to request the inverse through PluginManager. It rejects observed drift and requires the original ordered selection to be reproducible. For drift, unknown outcomes or a failed inverse, call `readProfileRecoveryState` and reconcile the profile manifest and patch against the recorded intent before restarting the Profile.

## Model Experience

### Host preview

#### What the model sees

None. Trusted Host callers access the service directly.

#### Token effect

None.

#### KV Cache effect

None.

## Known Limitations and Deferred Work

Profile writes use the native manager. Serialize external Profile edits and GIS activation requests because the native manager provides no compare-and-swap. Multi-operation plans remain advisory. The operator owns mapping completeness and readiness.

Path A captures the active host route revision at confirmation for a mapped tool. A route change invalidates that admission and its prepared calls.
