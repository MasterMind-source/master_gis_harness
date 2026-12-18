---
description: "GIS developer authoring profile composition."
kind: package-bundle
---

# GIS developer authoring

English | [中文](README.zh.md)

## Summary

GIS developer authoring profile composition.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The profile exposes six skills for developing and reviewing GIS tools, skills, manifests, resource packs, MCP integrations, and routes. Environment diagnosis is available through user invocation.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

The `gis-dev-authoring` preset selects the available tools and skills.

#### Token effect

Selected schemas and skill descriptions contribute to the prompt.

#### KV Cache effect

Changing the preset can change the reusable prefix.

## Known Limitations and Deferred Work

- The workbench targets Linux. Publishing requires a writable Session.
