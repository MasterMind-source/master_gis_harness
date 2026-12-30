---
description: "Find graph nodes within static network cost thresholds from a facility."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-network-access

English | [中文](README.zh.md)

## Summary

Find graph nodes within static network cost thresholds from a facility.

## Table of Contents

- [Usage](#usage)
- [Deployment and contract](#deployment-and-contract)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

Read the `nodes` layer in `graph.gpkg` and match the facility location and level. Pass that row’s `node_id` as `facility.nodeId`. A road ID or placeholder can cause `FACILITY_UNKNOWN`.

`network.access` calculates the minimum static costs for nodes within requested thresholds from or to one known facility node. The default-disabled bundle runs independently of other GIS plugins.

## Deployment and contract

Enable the bundle in a trusted DSH profile. Set the writable Session `workspaceRoot`, a separate read-only `runtimeRoot` and optionally `timeoutMs` (500–15,000, default 8,000). Create `runs/` in the workspace. For native execution, use Fedora Linux x86-64, CPython 3.14.5, SQLite 3.50.2, bubblewrap and GNU coreutils. Install the package’s `lib/backend-requirements.txt` into the runtime root with pip's `--require-hashes --only-binary=:all: --target` options. The native lock pins [NetworkX 3.6.1](https://pypi.org/project/networkx/3.6.1/). OCI uses the image’s system package. The worker accepts stable NetworkX 3.x releases starting at 3.6.1. The receipt records the loaded version, which must match the Dijkstra probe.

Pass `graphManifest` and `graphManifestSha256` for a regular `assets/<graph>/manifest.json`. The `gis-harness/network-graph@1.0` bundle declares `graph.gpkg` and `qc.json` in the same directory. The worker validates hashes, graph identity, QC, projected metre metadata, node and arc references, weak components, and the static cost model. The graph must declare `EXPLICIT_NONE_DECLARED` with an empty turns table and `ALLOW` U-turns.

Pass `facility.nodeId`, `direction`, `thresholds`, `outputMode`, `limits` and an unused `outputName`. `OUTBOUND` measures cost from the facility. `INBOUND` measures cost to it. Supply 1–32 distinct positive `{value, unit}` thresholds no greater than 1e12 and in the graph's unit, either metres or seconds. Membership includes equality with the threshold in the worker's floating-point costs. The facility has cost zero. Threshold counts preserve request order. The node-only output mode uses `edges: NONE`, `coverage: NONE` and `mergeFacilities: false`.

The worker caps the GeoPackage at 67,108,864 bytes, and the manifest and QC file at 64 KiB each. `limits.maxVisitedNodes` caps the admitted graph and `limits.maxOutputNodes` caps the widest node result. Both range from 1 to 24,000. The combined output must fit in 2 MiB even when the node limit permits more. A graph may contain up to 64,000 arcs. The requested wall clock limit `limits.timeoutMs` is bounded by the deployment timeout. The network-isolated worker processes one call at a time with a 512 MiB address-space limit and 6 CPU seconds.

The tool publishes `access.json`, `qc.json` and `receipt.json` together under `runs/<outputName>/`. The node list covers the widest threshold and is ordered by cost and then node ID. A node belongs to each threshold at or above its cost. The receipt binds the graph, request, backend and output hashes. An existing result is protected by exclusive publication. A cancellation received during successful publication returns `OUTPUT_COMMITTED` with the receipt reference.

## Dev Note

None.

## Verified readback

Supply a digest-pinned manifest from assets or from a completed graph build under runs. The worker checks the cost of every reachable node against the directed arcs. Set edges to FRACTIONS for network isochrones as intervals of each original arc, in its stored direction. Fractions use uniform cost along each arc. All thresholds share the node and interval budgets. The returned facts bind to access.json. The resource broker admits this CPU workload with one worker thread.

## Model Experience

### Network access summary

#### What the model sees

`network.access` — The structured result contains the facility node, direction, counts for each threshold, and references to the result and receipt. The node list and costs stay in the result artifact.

#### Token effect

Tool output grows with the threshold count, which is capped at 32. Node rows stay outside the tool response.

#### KV Cache effect

The tool uses ordinary Session history and introduces no cache settings.

## Known Limitations and Deferred Work

- The tool accepts a pre-resolved facility node. Coordinate snapping, multiple facilities, complete or partial arc exports, coverage polygons, restricted turns and live traffic costs are deferred. Engineering checks cover graph reachability and artifact integrity. Real travel rules and coverage remain unverified.
