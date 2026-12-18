---
description: "Isolated Python and GDAL resources for raster processing."
kind: package-reference
---

# Shared raster runtime

English | [中文](README.zh.md)

## Summary

Isolated Python and GDAL resources for raster processing.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

This internal package contains bounded Python/GDAL descriptor, snapshot, grid-comparison and no-replace publication primitives shared by the raster Plugin packages. It is not a logical GIS Plugin, registers no Cordis entry and exposes no Tools or Services.

`gis-raster-io`, `gis-raster-grid` and `gis-raster-algebra` consume this runtime independently. They do not depend on one another and retain their own Tool contracts, validation policy and package lifecycle.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

`@deepseek-ai/dsh-raster-runtime` supplies host functionality. Its caller controls what reaches the model.

#### Token effect

Only material included by the caller contributes tokens.

#### KV Cache effect

Cache reuse depends on the caller’s request prefix.

## Known Limitations and Deferred Work

- This internal resource package cannot run as a standalone tool.
