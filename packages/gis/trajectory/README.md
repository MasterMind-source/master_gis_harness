---
description: "Audited preparation of approved GeoPackage point trajectories."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-trajectory

English | [中文](README.zh.md)

## Summary

Audited preparation of approved GeoPackage point trajectories.

## Table of Contents

- [Usage](#usage)
- [Prepare observations](#prepare-observations)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

Enable the optional `gis-trajectory` entry on a Linux Host with the native local subprocess runtime, bubblewrap, GNU coreutils and system Python with GDAL. Set the exact `gdalVersion`, the canonical `workspaceRoot` and the approved `datasets`. Each registration specifies a workspace-relative GeoPackage path, layer and string fields for source row, object and observation time. Register a WGS84 UTM EPSG code and approved easting/northing bounds in metres. Calls require an attached Session with write access to that workspace.

## Prepare observations

`trajectory.prepare` takes the registered asset ID, layer and field mapping, a duplicate policy, a positive gap in seconds with up to six fractional digits, `outlier_policy: {mode: "flag_only"}` and a new directory name directly in the workspace. The input must contain finite nonempty 2D Points and explicit RFC3339 times. Row and object identifiers begin with a letter or digit and use letters, digits, dots, underscores, colons or hyphens. The service processes a stable single-file database with rollback journaling.

The tool sorts by object, UTC instant and row ID. With `collapse_exact`, observations at the same object and UTC instant may share a prepared point if their coordinates and business attributes agree. The audit retains each original timestamp, row ID and decision. Successive observations remain in the same segment when the gap equals the threshold. Longer gaps or a change of object start a new segment. A segment may contain one observation.

Success publishes `prepared.gpkg`, `segments.csv`, `audit.csv`, `qc.json` and `manifest.json` after readback. The worker uses a no-network sandbox and a read-only input copy. The output directory is published with a Linux no-replace rename. Failure before publication leaves the workspace without the requested directory. If publication or process exit is uncertain, the tool retains staging and refuses subsequent runs until the Host is inspected. [SDK replay scenario](../../../snapshots/sdk/gis-trajectory/snapshot.yml)

## Dev Note

None.

## Workflow execution

The trajectory worker requests one CPU thread. Before publication, the adapter checks that the manifest and QC file agree with the returned counts. The model summary includes the manifest digest and byte length.

## Model Experience

### Trajectory preparation

#### What the model sees

`trajectory.prepare` — The preparation tool schema, or a bounded result containing status, output directory, counts, manifest path and scientific status. Failures include a native tool error. Raw point positions and source row IDs remain in the output files.

#### Token effect

Each result contains a fixed summary independent of the number of prepared points.

#### KV Cache effect

The enabled tool schema joins the request's tool set. The bounded result enters normal tool history.

## Known Limitations and Deferred Work

- This release prepares projected WGS84 UTM points with structural QC. Distance, speed, explicit exclusion, MovingPandas stop detection and relations to regions are deferred. Keep source accuracy, sampling method, gaps and projection limitations with downstream analysis.
