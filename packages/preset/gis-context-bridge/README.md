---
description: "GIS workbench context and capability discovery composition."
kind: "package-reference"
---

# @deepseek-ai/dsh-gis-context-bridge

English | [中文](README.zh.md)

For authorized Sessions, the pre-step hook adds verified RPC selection snapshots as data in a logged context message. User text and attachment names cannot supply these snapshots.

The workbench registers fixed GIS rules in a system prompt section. The pre-step hook selects bounded facts for the authorized Session, then adds a user-role message when the facts change or disappear from the current history. Deployments can supply a trusted, Session-scoped candidate and authorization source for revision-bound CRS and extent observations. When no observations are available, these fields are unknown. Revocation replaces earlier bridge messages in the model-facing surface and retains their original committed events in the Session log.

Set `GIS_DOCTOR_SNAPSHOT` to the absolute path of an atomically published `gis-doctor --json` report for the profile. The bridge uses its modification time and the configured TTL, which defaults to 60 seconds. Discovery exposes no expired readiness value. MCP tools require a profile allowlist and a live registration. Skill visibility follows the workbench model allowlist and native skill invocation policy.
