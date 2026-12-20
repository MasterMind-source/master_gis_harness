---
description: "Assess GIS capability reuse and prepare a review-only tool specification."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-agent-plugin-creation

English | [中文](README.zh.md)

## Summary

Assess GIS capability reuse and prepare a review-only tool specification.

## Table of Contents

- [Usage](#usage)
- [Review a capability](#review-a-capability)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

A trusted Host consumer can evaluate whether an existing GIS tool fits a request or produce a versioned specification for review. The optional bundle starts disabled. It uses the native Agent and Tool services.

## Review a capability

Call `ctx.gisAgentPluginCreation.propose(agent, toolSet, brief, review, signal)` with the actual live Agent and the native admission for its current step. The version 1 brief names a capability and optional candidate. The trusted Host supplies a version 1 review for that Session and capability, with scoped search evidence, reviewed capability observations and known identifiers already in use. Evidence has an ID, kind and SHA-256. The caller checks authenticity and authorization before supplying it.

The service returns `REUSE_RECOMMENDED` when an observed suitable tool remains admitted with the reviewed native declaration hash. Calculate that hash with `creationToolSchemaSha256`. A suitable but unavailable tool or unknown fit yields `BLOCKED`. A request for a new specification needs reviewed scoped coverage and a search evidence reference.

A reviewable candidate supplies a proposed ID, an unused Tool name, bounded object-rooted input and output Schema JSON, coordinate and NoData policy, unit, licence evidence, resource ceilings, dependencies and QC checks. Schemas use the native DSH subset. The brief includes source-integrity, negative-case and result-readback checks. GIS plugin dependencies and collisions block the proposal. A successful specification records read-only source access, exclusive output intent and a required receipt. Its status is `REVIEW_REQUIRED`; the versioned handoff records the existing A/B/C verification stages for Main.

## Dev Note

After independent authorization, call `ctx.gisAgentPluginCreation.scaffold(agent, toolSet, brief, review, authorizedRevision, signal)` to recheck admission and the approved revision. The Host can also supply its approved `canonicalId` and `reviewDigest` directly to `scaffoldPlugin`. The private `gis-candidate-*` package contains a manifest and a fixed fingerprint worker. `trialPlugin(files)` checks the declared sandbox I/O without loading the worker. `auditPlugin(files)` binds the trial and policy findings to the exact UTF-8 file tree. Each step returns a Host-only `gis.receipt.v2`.

Provision a single-writer log with `RevocationStore.initialize(path, authorityPublicKey)` in a private directory. Pin the returned checkpoint separately. Open `new RevocationStore(path, authorityPublicKey, checkpoint)` and use caller-owned Ed25519 key objects. `signPlugin(files, audit, releaseId, privateKey, store)` rechecks the passing audit. Call `verifyPlugin(release, pinnedPublicKey, store)` immediately before each use and pass only the returned immutable files to the sandbox.

Call `store.revoke({ by, value }, authorityPrivateKey)` for a `pluginDigest`, `keyFingerprint` or `releaseId`. Persist the new checkpoint separately. Stale readers, missing records, invalid signatures and revoked releases block verification. Stop after an I/O failure and reconcile the log with the trusted checkpoint before reopening.

## Model Experience

### Host review

#### What the model sees

`@deepseek-ai/dsh-gis-agent-plugin-creation` — The package exposes a Host service. A trusted Host consumer chooses what review evidence to present.

#### Token effect

Evaluation runs locally on the bounded review and proposed contract.

#### KV Cache effect

The service makes no changes to prompts or Tool declarations.

## Known Limitations and Deferred Work

- The Host owns scoped evidence, authorization, key custody, the latest checkpoint and installation. The 1 MiB log requires a private path and one writer. The template supports only a sandboxed source fingerprint. A passing dry run certifies no scientific or legal result.
