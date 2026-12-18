---
description: "GIS workbench context and capability discovery composition."
kind: package-reference
---

# @deepseek-ai/dsh-gis-context-bridge

English | [中文](README.zh.md)

## Summary

GIS workbench context and capability discovery composition.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

For authorized Sessions, the pre-step hook adds verified RPC selection snapshots as data in a logged context message. User text and attachment names cannot supply these snapshots.

The workbench registers fixed GIS rules in a system prompt section. The pre-step hook selects bounded facts for the authorized Session, then adds a user-role message when the facts change or disappear from the current history. Deployments can supply a trusted, Session-scoped candidate and authorization source for revision-bound CRS and extent observations. When no observations are available, these fields are unknown. Revocation replaces earlier bridge messages in the model-facing surface and retains their original committed events in the Session log.

Set `GIS_DOCTOR_SNAPSHOT` to the absolute path of an atomically published `gis-doctor --json` report for the profile. The bridge uses its modification time and the configured TTL, which defaults to 60 seconds. Discovery exposes no expired readiness value. MCP tools require a profile allowlist and a live registration. Skill visibility follows the workbench model allowlist and native skill invocation policy.

The bridge projection records the event positions of its selections. Revocation replaces only those messages still present on the Session surface. Replay rebuilds these positions from the log.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

`@deepseek-ai/dsh-gis-context-bridge` supplies host functionality. Its caller controls what reaches the model.

#### Token effect

Only material included by the caller contributes tokens.

#### KV Cache effect

Cache reuse depends on the caller’s request prefix.

## Known Limitations and Deferred Work

- Availability depends on the active profile and its workspace permissions.
