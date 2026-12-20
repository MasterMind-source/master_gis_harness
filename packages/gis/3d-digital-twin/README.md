---
description: "Project approved offline observations onto stable digital twin object states."
kind: package-bundle
---

# Offline object state projection

English | [中文](README.zh.md)

## Summary

Project approved offline observations onto stable digital twin object states.

## Table of Contents

- [Usage](#usage)
- [Deploy and invoke](#deploy-and-invoke)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

`gis-3d-digital-twin@0.1.0` registers `three_d.twin.project_state`. It maps approved, numeric SensorThings-shaped observations onto stable object/state keys at an explicit event-time cutoff. GIS plugin package, tool and service dependencies are zero.

## Deploy and invoke

Use DSH 0.2.2-rc.1 with native Session, tools, sandbox policy and local subprocess services. The tested backend uses Fedora x86-64, CPython 3.14, Bubblewrap and GNU coreutils. The standard-library worker runs offline.

Set a canonical absolute `workspaceRoot` and `inputs` approvals. Each approval gives `mappingPath` as `assets/name/mapping.json`, lowercase `mappingSha256` and `observationsSha256`, `mappingVersion`, `source`, `sourceVersion` and `terms`. The approved sibling file is `observations.json`. Calculate `bundle_revision` as SHA-256 over compact UTF-8 JSON `[mappingSha256,observationsSha256]` followed by one LF. Use a writable Session and an existing `runs/` directory.

```json
{"schema_version":"1","mapping_ref":"assets/tide-gauges/mapping.json","bundle_revision":"<64 lowercase hex digits>","as_of":"2024-01-15T00:37:00Z","output_dir":"runs/gauge-state"}
```

The mapping uses `schema_id` of `gis-harness/twin-mapping@1.0`, the approved `mappingVersion`, `observationProfile` of `sensorthings_numeric_as_of_v1` and up to 128 `bindings`. Each binding declares `streamId`, `objectId`, `stateKey`, `unit`, `datum` and `maxAgeSeconds`. Stream IDs and object/state key pairs are unique.

The observation page is a closed JSON object with a `value` array of up to 25,000 records. Each record has a string `@iot.id`, scalar `phenomenonTime`, numeric `result`, expanded `Datastream` containing its string `@iot.id`, and `parameters` with `qualityCode`, `unit`, `datum` and optional comma-delimited source flags. Times use UTC or explicit numeric offsets and support up to six fractional digits. Units and datums must match their binding exactly. Numeric results within the profile retain exact decimal values in the projection.

For each state, the tool uses the latest VERIFIED reading at or before `as_of`. Equal normalized observation identities collapse. Conflicting payloads for the same identity reject the batch. Distinct eligible observations at the latest instant agree on a value or produce a CONFLICT state with the count and sampled IDs. A selection is CURRENT through its configured freshness limit, then STALE. States without eligible observations are MISSING. The projection uses event time, independent of input order and API retrieval time.

Read `projection.json`, `summary.json` and `receipt.json` in the new result directory. Cancellation waits for worker exit. `OUTPUT_COMMITTED` identifies the receipt if the atomic publication completed before cancellation settled.

Readback checks the normalized cutoff and each selected observation age at microsecond precision. Mapping declarations must name the unit and datum explicitly.

The tool returns `evidence` and records its `gis.receipt.v2` fields in `receipt.json`. Each measurement references the SHA-256 of the primary artifact. The worker requests one CPU thread through the resource broker.

## Dev Note

None.

## Model Experience

### As-of state projection

#### What the model sees

`three_d.twin.project_state` returns the selected time, mapping version, bounded observation and status count summaries, and projection and receipt references.

#### Token effect

Observation details and tied identifiers stay in the projection artifact. Response size remains bounded across batches.

#### KV Cache effect

Enabling the bundle adds one tool declaration. Each invocation appends one bounded summary to Session history.

## Known Limitations and Deferred Work

- The profile covers offline numeric batches and an explicit cutoff. Streaming, reconnect, scene synchronization, georeferencing, datum conversion, complete SensorThings conformance, predictions, physical accuracy and remote control remain outside this profile.
