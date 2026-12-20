---
description: "Profile-scoped bundled GIS skills."
kind: package-reference
---

# GIS bundled skills

English | [中文](README.zh.md)

## Summary

Profile-scoped bundled GIS skills.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The Profile registers admitted standard Skill directories at bundled precedence. Project Skills can override an installed Skill of the same name. Set `GIS_SKILLS_ROOT` to the absolute path of a standalone Skill directory when deploying outside the repository checkout.

Packed profiles use the `skills/` directory beneath the active profile. Set `GIS_SKILLS_ROOT` to select another installed directory. The profile allowlist controls which GeoAI skills are visible. Discovery reads their names and descriptions. The skill tool reads the full guide when requested.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

`@deepseek-ai/dsh-skill-gis-bundled` supplies host functionality. Its caller controls what reaches the model.

#### Token effect

Only material included by the caller contributes tokens.

#### KV Cache effect

Cache reuse depends on the caller’s request prefix.

## Known Limitations and Deferred Work

- Availability depends on the active profile and its workspace permissions.
