---
description: "Find static directed shortest paths in authorized GeoPackage network graphs."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-network-route

English | [中文](README.zh.md)

## Summary

Find static directed shortest paths in authorized GeoPackage network graphs.

## Table of Contents

- [Usage](#usage)
- [Deployment and contract](#deployment-and-contract)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

`network.route` returns the shortest directed route between two graph node IDs. Native mode pins NetworkX 3.6.1 and the v7 CPU image pins 3.7. The receipt records the verified version. Routing uses static length in metres or a registered static travel cost in seconds. The default-disabled bundle loads independently of other GIS plugins.

## Deployment and contract

Enable the bundle in a trusted DSH profile. Set the writable Session `workspaceRoot`, a separate read-only `runtimeRoot` and optionally `timeoutMs` (500–15,000, default 8,000). Create `runs/` in the workspace. Provision Fedora Linux x86-64 with CPython 3.14.5, SQLite 3.50.2, bubblewrap and GNU coreutils. Install the package’s `lib/backend-requirements.txt` into the runtime root with pip's `--require-hashes --only-binary=:all: --target` options. The worker uses the verified NetworkX wheel and the Python SQLite module. [NetworkX release](https://pypi.org/project/networkx/3.6.1/)

Pass `graphManifest` and `graphManifestSha256` for a regular `assets/<graph>/manifest.json`. The `gis-harness/network-graph@1.0` bundle includes sibling `graph.gpkg` and `qc.json` with declared SHA-256 and sizes. The GeoPackage has `nodes`, `arcs`, `turns` and `source_map` tables and projected metre metadata. The tool verifies the input bytes, graph identity, declared counts, QC, arc directions, source mappings and costs. It reads files in the authorized Session workspace and validates them independently of the producer.

Pass `origin.nodeId`, `destination.nodeId`, `objective`, `limits` and an unused `outputName`. The objective is either `length` with `m` and `length_m`, or `time` with `s` and `cost`. Both use `turnPolicy: REJECT_IF_PRESENT`. The graph must declare `EXPLICIT_NONE_DECLARED` with an empty turns table and `ALLOW` U-turns. Unknown endpoints, unreachable destinations, unknown turn status and restricted turns return errors. An identical origin and destination returns one node and zero arcs at zero cost. Of parallel arcs, the lowest cost is selected, with equal costs ordered by arc ID and parallel key.

The workspace input is limited to a 67,108,864-byte GeoPackage and 64 KiB per manifest or QC file. The lower of `limits.maxVisitedNodes` and 24,000 bounds the entire admitted graph. The graph may contain up to 64,000 arcs. The requested wall-clock limit is bounded by the deployment timeout. The worker is network-isolated and limited to one active call, 512 MiB address space and 6 CPU seconds.

The tool publishes `route.json`, `qc.json` and `receipt.json` together under `runs/<outputName>/`. The route records the original ordered arc IDs, parallel keys, source mappings, direction and cost. The receipt binds the source, graph, backend and output hashes. An existing result cannot be overwritten. Cancellation during successful publication returns `OUTPUT_COMMITTED` with the receipt reference.

## Dev Note

None.

## Verified readback

Supply a digest-pinned manifest from assets or from a completed graph build under runs. A reverse search checks the selected optimum independently of the arc sum. The result and receipt.json bind the verified route cost and arc count to route.json. The resource broker admits this CPU workload with one worker thread.

## Model Experience

### Route summary

#### What the model sees

`network.route` — The structured result provides route length or static time, node and arc counts, and references to the route and receipt. Ordered arcs and their source history are available in the route artifact.

#### Token effect

Tool output size is independent of route length apart from the numeric summary and reference lengths.

#### KV Cache effect

The route tool does not change cache settings. Its summary and references appear in ordinary Session history.

## Known Limitations and Deferred Work

- The tool computes single origin-to-destination routes on a prenoded directed graph. Coordinate snapping, waypoints, graph construction, turn restrictions, time-dependent traffic, routing access rules and route geometry export are deferred. Engineering checks confirm traversal of the supplied topology and costs. Road legality, scientific suitability and travel accuracy remain unverified.
