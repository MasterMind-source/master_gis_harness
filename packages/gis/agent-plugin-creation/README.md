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

None.

## Model Experience

### Host review

#### What the model sees

`@deepseek-ai/dsh-gis-agent-plugin-creation` — The package exposes a Host service. A trusted Host consumer chooses what review evidence to present.

#### Token effect

Evaluation runs locally on the bounded review and proposed contract.

#### KV Cache effect

The service makes no changes to prompts or Tool declarations.

## Known Limitations and Deferred Work

- Review coverage is scoped to the supplied Host evidence. The service checks native step admission and Schema identity. It has no basis to verify global installation, scientific suitability or legal sufficiency. Identifier reservation, task claims, code generation, build, installation and activation remain with their existing owners.
