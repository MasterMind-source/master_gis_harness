---
description: "Build auditable directed road graphs from pre-noded GeoPackages."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-network-build

English | [中文](README.zh.md)

## Summary

Build auditable directed road graphs from pre-noded GeoPackages.

## Table of Contents

- [Usage](#usage)
- [Register roads and choose costs](#register-roads-and-choose-costs)
- [Read the versioned graph](#read-the-versioned-graph)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

Map every raw level to an integer string in a flat `levels.valueMap`, for example `{"0":"0"}`. Use positive levels for bridges and negative levels for tunnels. Supply the registered flag columns separately.

This optional Host plugin requires the pinned Linux x86-64 backend in [the release profile](src/backend-profile.json), including CPython 3.14, PyQGIS, GDAL, GEOS and PROJ. The worker accepts stable NetworkX 3.x releases starting at 3.6.1 and records the loaded version in the graph manifest. If the build worker loads a different NetworkX version than the startup probe, the Host rejects the build with `BACKEND_UNAVAILABLE` before publishing. The OCI worker uses the image’s system package. For native execution, install the locked NetworkX wheel into a dedicated directory with `python3.14 -m pip install --only-binary=:all: --require-hashes --target <backend-dir> -r lib/requirements.lock`. Configure its canonical absolute path as `backendRoot` outside the Session workspace. Native execution uses a local subprocess and bubblewrap with networking disabled. GIS plugin dependencies are zero.

## Register roads and choose costs

Register the workspace-relative GeoPackage path, layer, source ID, level and direction fields under `datasets`. Approve numeric speed and discrete bridge and tunnel fields when provided. Record source attribution, URL, acquisition instant and the turn declaration. Supply unique text IDs using letters, digits, period, underscore, colon or hyphen. Use finite 2D line parts in a metre-based projected EPSG CRS. An explicit levels map converts source values to integers encoded as strings between −99 and 99. A bridge flag of 1 requires a positive level, a tunnel flag of 1 requires a negative level. Omitted bridge and tunnel fields leave the approved level as the sole topology rule.

Call `network.build` with the registered fields and the direction map. When a request identifies an authorized layer but uses the wrong fields, the refusal lists its registered fields. FWD follows the source geometry, REV reverses it, BOTH creates two directed arcs, and CLOSED contributes only to source counts. `PRENODED` expects each same-level intersection to be an exact common endpoint. Crossings at different levels stay separate. The tool refuses overlaps and intersecting line interiors. Set `snapToleranceM` to 0. Coordinates are preserved, and `coordinatePrecisionM` sets the node key precision. Two distinct same-level endpoints that produce the same key cause refusal. Parallel paths between the same endpoints retain separate arcs.

Length in metres uses the planar line length. Time in seconds divides length by the approved positive speed after converting km/h or m/s. Each arc has uniform cost per metre. The call takes the approved `turns.status`, null `input` and `layer`, and `uTurn: ALLOW`. `UNKNOWN` yields `TURN_RULES_UNKNOWN`. A consumer must check that declaration before treating the graph as usable for unrestricted turns.

Default budgets allow 64,000 source features, 24,000 nodes, 64,000 directed arcs, 300,000 vertices, 500,000 intersection checks and 64 MiB of combined output. Lower request limits still apply.

## Read the versioned graph

Create a real `runs` directory in the writable Session workspace and supply an unused directory name with `outputDir`. The Host reads back and atomically publishes `graph.gpkg`, `qc.json` and `manifest.json`. The graph format is `gis-harness/network-graph@1.0`. Consumers check the schema version, file hashes and turn policy before using the four tables `nodes`, `arcs`, `turns` and `source_map`. Source fractions follow the input part order for both arc directions. Weak and strong components remain separate, and disconnected components are preserved.

The `graph_id` is the SHA-256 of the fields listed in the [graph descriptor](src/graph-contract.json). The source is represented by its GeoPackage hash. File entries contribute hashes and sizes. Canonical UTF-8 JSON uses Python 3.14 JSON number serialization, sorted object keys and compact separators. Directory paths and call receipts are excluded. Changing costs, rules, inputs, backend or file bytes may create a different identity. Node and arc IDs are scoped to their graph version.

## Dev Note

None.

## Verified readback

The worker reopens graph.gpkg and recounts nodes, directed arcs and connected components from its stored topology. The Session receipt binds these facts to the GeoPackage digest. Use the manifest reference and its digest when opening the graph in a route or access tool. The resource broker admits this CPU workload with one worker thread.

## Model Experience

### Road graph construction

#### What the model sees

`network.build` — The tool schema, graph version, manifest reference, component summaries and limitations.

#### Token effect

The result has bounded summaries and artifact identities. Road coordinates and lineage are stored in the GeoPackage.

#### KV Cache effect

The enabled schema joins the request's tool set. Results enter normal tool history.

## Known Limitations and Deferred Work

- The tool validates pre-noded lines at zero snap tolerance. Automatic noding, snapping, explicit cross-level connector arcs, static turn-table import, U-turn prohibitions and routing are deferred. The turns table is empty. Cost uses source speeds and planar distance. Scientific validation remains `UNVERIFIED`. Set `DSH_GIS_NETWORK_BACKEND_DIR` to the installed NetworkX directory to enable the keyless replay scenario. [SDK replay](../../../snapshots/sdk/gis-network-build/snapshot.yml)
