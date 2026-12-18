---
description: "Native tool execution boundary for GIS workbench presets."
kind: package-reference
---

# GIS workbench policy

English | [中文](README.zh.md)

## Summary

Native tool execution boundary for GIS workbench presets.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The preset checks workspace roots and read-only tool access before dispatch. Only developer profiles can enable source trials with `authoring`.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

`@deepseek-ai/dsh-gis-workbench-policy` supplies host functionality. Its caller controls what reaches the model.

#### Token effect

Only material included by the caller contributes tokens.

#### KV Cache effect

Cache reuse depends on the caller’s request prefix.

## Known Limitations and Deferred Work

- Availability depends on the active profile and its workspace permissions.
