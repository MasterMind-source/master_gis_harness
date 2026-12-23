---
description: "Bounded LAS/LAZ point-cloud inspection, conversion, clipping and tiling through fixed PDAL recipes."
kind: package-bundle
---

# GIS point-cloud IO

English | [中文](README.zh.md)

## Summary

Bounded LAS/LAZ point-cloud inspection, conversion, clipping and tiling through fixed PDAL recipes.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

`@deepseek-ai/dsh-gis-pointcloud-io` owns the stable `pointcloud.io` Tool for bounded LAS/LAZ inspection, conversion, rectangular clipping and fixed grid tiling. It uses a small allowlist of PDAL readers, `filters.crop`, `filters.splitter`, and LAS/LAZ writers.

The Tool accepts workspace-relative nonsymlink paths and publishes a new output directory after PDAL read-back checks. Input suffixes other than `.las` and `.laz` return `FORMAT_UNSUPPORTED` before PDAL starts. It does not accept arbitrary PDAL pipelines, shell arguments, URLs, reprojection, classification, denoising, filtering, or surface generation. COPC is deliberately disabled until a separate build and metadata fidelity audit is complete.

The receipt records source/output hashes, point counts, bounds, CRS, backend identity and limitations. A PASS is an engineering/file invariant result; scientific accuracy, registration and classification remain UNVERIFIED. The package expects a host-provided Python interpreter and `/usr/bin/pdal`; exact build and license closure must be pinned by the host profile.

## Dev Note

None.

## Workflow execution

The PDAL worker requests one CPU thread. Clipping checks that the bounds use the embedded horizontal CRS through the sandbox's GDAL bindings. Before publishing files, the adapter checks that the staged manifest matches PDAL readback.

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `pointcloud.io`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- Availability depends on the active profile and its workspace permissions.
