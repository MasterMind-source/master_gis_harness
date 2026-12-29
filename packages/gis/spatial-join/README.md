---
description: "Bounded QGIS spatial relations, joins, counts and pair-weighted aggregates."
kind: package-bundle
---

# GIS vector spatial join

English | [中文](README.zh.md)

## Summary

Reference for the opt-in `gis-vector-spatial-join` Plugin, `qgis` variant, software version 1.0.0. It contributes exactly one native Tool, `spatial.relate`, using the GIS sandbox. The historical `spatial.count_intersections` and `vector.clip` are neither registered nor changed by this package.

The Session receipt includes the producer and schema versions, success flag, Session and call IDs, and output digest. Use the original call ID and output path for delivery. Both IDs must be free of control characters and at most 128 characters long.

## Table of Contents

- [Configuration and deployment](#configuration-and-deployment)
- [Verification](#verification)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Configuration and deployment

Mount the named exports through native Cordis Loader, with Tools, native executor and local subprocess provider already mounted. The bundled patch is disabled until an operator supplies every Config property. Set `python` to the worker’s sandbox-approved interpreter, such as `/usr/bin/python3`, with QGIS, osgeo and Qt installed. An unsupported path fails with `CONFIG`. Set `workspaceRoot` to a canonical authorization directory. All Session workspaces must be within that root. Required positive integer budgets are `maxFileBytes` (each source), `maxOutputBytes`, `maxFeatures` (each source), `maxFields`, `maxPairs`, `maxCandidates` (including independent QC), `maxOutputRows`, and `timeoutMs`. Upper ceilings are 128 MiB per file, 1000000 matched pairs and candidates per pass, 100000 output rows, 100000 features per source, 128 fields, and 300000 ms. Each caller limit may only tighten its corresponding Config value.

The host checks directories from the volume root, including the Windows drive. On Windows use a Linux OCI worker with QGIS. Configure `QT_QPA_PLATFORM=offscreen` for direct worker tests; the native engine sets it for its managed worker. Readiness is established by an actual QGIS query in the isolated test runner, never a hardcoded version claim. See [deployment.json](deployment.json) for external system runtime requirements and redistribution limitations. Deploy QGIS separately.

The Tool accepts two explicit `{input,layer}` references, a `mode`, directed `predicate`, new `output`, and the mode-specific arguments in [CONTRACT.md](CONTRACT.md). Paths are Session-relative single closed `.gpkg` files under authorized existing parents. URLs, traversal, compound data sources and symlink components are refused. No implicit reprojection, geometry repair, first match, field renaming, backend fallback or network access occurs.

Both inputs must declare identical CRS WKT. On `CRS_MISMATCH`, reproject both inputs to a common CRS before joining. Field identifiers may include Chinese and must start with a letter. Each name, including any prefix or generated suffix, must fit in 63 UTF-8 bytes. Use ASCII for layer names and `b_prefix`. For delivery, choose ASCII filenames for the GeoPackage and ZIP.

QGIS index insertion and exact predicate failures return `BACKEND_FAILED` before publication. The complete receipt is limited to 192 KiB, including metadata, before publication. Backend facts are schema-validated and checked against the request and both QC passes; malformed or oversized facts fail without publication. A successful call returns hashes, backend versions, field definitions, counts and full OGR readback QC. Each input’s `sha256` identifies the workspace file and `snapshotSha256` matches the staged digest in its output row references. The model receives a bounded projection of status, predicate, output, metrics and QC rather than source records. Missing prerequisites, invalid inputs, cancellation and limits fail the native call. On `PUBLICATION_UNKNOWN`, `OUTCOME_UNKNOWN` or `CLEANUP_FAILED`, stop dependent work and inspect retained paths, ownership and hashes before retrying. A failed confirmation leaves the published file in place. Cleanup refuses a replacement staging directory.

## Verification

Use an approved Python with QGIS, osgeo, and pytest. Set `PYTHON` to the interpreter path and `READ_ONLY_HOST` to the built Host checkout. Set `TEST_OUTPUT` to an absolute path for an isolated test output directory outside the source tree.

```sh
QT_QPA_PLATFORM=offscreen "$PYTHON" -m pytest -q packages/gis/spatial-join/tests
QT_QPA_PLATFORM=offscreen "$PYTHON" packages/gis/spatial-join/test-isolated.py --host "$READ_ONLY_HOST" --output "$TEST_OUTPUT"
```

The isolated runner uses its own `sys.executable`, sources copied into an isolated test directory, read-only links to built Host peers, strict TypeScript declaration checking, the ordinary package-local `tsdown.config.ts` build, npm pack, SHA-256 equality checks between source/packed/unpacked `backend.py`, and native Tools.execute/Loader tests against the unpacked artifact. It writes logs, package hash and actual QGIS/GDAL/GEOS/PROJ query results outside the source tree. There is no package-manager install or mutation of shared dependencies. Native tests cover cancellation, deadline, reload disposal, source changes and publication races. A full product-profile recorded Session and Windows distribution are unverified. Numerical evidence concerns the bounded spatial relation rules, not general scientific suitability, source data accuracy or a legal compliance certification.

## Dev Note

None.

## Workflow execution

The relation worker requests one CPU thread. The workflow declaration requires matching coordinate reference systems and units for the inputs.

## Model Experience

### Spatial relation results

#### What the model sees

`spatial.relate` returns status, mode, predicate, output path, layer, digest, feature count, metrics and selected QC fields. Check both CRS definitions and the direction of the predicate. Estimate fanout before selecting a left join. Review candidate_work for the QGIS pass and qc_candidate_work for each independent readback. Both passes enforce the same ceiling separately. The indexed side accepts up to four million attribute cells. Grouping stops beyond half a million group and reducer slots. Never infer a complete result from a refused run.

#### Token effect

The tool schema adds a fixed cost. Each call adds a summary or an error. Feature rows stay in the GeoPackage.

#### KV Cache effect

Appending the result preserves the request prefix. Paths, hashes and counts vary in the suffix. Enabling or disabling the tool changes the schema list.

## Known Limitations and Deferred Work

- Only the Linux QGIS variant is verified. Independent OGR QC uses a separate in-memory SQLite RTree reconstructed from envelopes. QGIS and OGR both use GEOS, so independent enumeration does not provide a second topology kernel. Deployment supplies QGIS/Qt/GDAL/GEOS/PROJ; the package is not self-contained. Full product-profile Session replay, PluginManager install/remove, Windows, complete dependency licensing/SBOM and general scientific certification remain unverified.
