---
description: "Inspect authorized GPS RINEX 2.11 observations and preserve QC evidence."
kind: package-bundle
---

# GPS RINEX observation inspection

English | [中文](README.zh.md)

## Summary

Inspect authorized GPS RINEX 2.11 observations and preserve QC evidence.

## Table of Contents

- [Usage](#usage)
- [Deploy and invoke](#deploy-and-invoke)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

`gis-gnss-processing@0.1.0` registers `gnss.inspect_observation`. It reports coverage, timing, observation availability and loss-of-lock indicators for a bounded GPS RINEX 2.11 observation scan. GIS plugin package, tool and service dependencies are zero.

## Deploy and invoke

Install the bundle in DSH 0.2.2-rc.1 with native Session, tools, sandbox policy and local subprocess services. Provision the hash-locked GeoRinex 1.16.2 Linux x86-64 CPython 3.14 runtime with the delivery wheelhouse and offline installer. Its `runtime-manifest.json` SHA-256 is `80133f4b410805870f369cd78e7ef93956a58344596a5fff616ff9e0bc34fc94`. The runtime manifest identifies every installed file before import. Bubblewrap runs the reader without network access. [GeoRinex distribution](https://pypi.org/project/georinex/1.16.2/)

Enable the bundle with canonical absolute `workspaceRoot`, canonical absolute `runtimeRoot`, and an `inputs` array. Each approval includes a path under `assets/`, the exact lowercase `sha256`, `source`, `sourceVersion` and `terms`. Supply a plain observation file and create a real `runs/` directory with Session write permission.

```json
{"input_path":"assets/ab020270.21o","max_epochs":120}
```

The byte limit is 4 MiB. The epoch limit is 4,096 by default and callers may request a smaller prefix. A complete scan reports the total. A limited scan reports `EPOCH_LIMIT` and a null total, and its counts and checks cover only the scanned prefix. The supported input is explicit GPS time and GPS RINEX 2.11 OBS. The adapter retains seven decimal places in source timestamps and leaves their timescale intact. It accepts ordinary observations, the power-interruption flag, and comment-only header events.

Observation opportunities comprise each declared code for each tracked satellite at each scanned epoch. Blank and numeric-zero fields count as missing. The parser counts loss-of-lock bit zero among present carrier-phase observations with a recorded LLI. A warning records source flags. Independent cycle-slip detection requires separate validation. The sampling check compares successive source epochs with the header's declared interval. Missing interval metadata or missing LLI evidence produces an unknown check.

The host publishes `inspection.json`, `summary.json` and `receipt.json` together in a run directory derived from the Session and call identity. The receipt records source and output hashes, the verified runtime, scan scope and check statuses. The deadline is 25 seconds before publication. Cancellation waits for worker exit. `OUTPUT_COMMITTED` identifies a published receipt if cancellation races publication. `OUTCOME_UNKNOWN` blocks further calls in that instance pending inspection.

The reader reconciles observation presence for each epoch, satellite and code with GeoRinex. The published inspection is checked for per-code totals, GPS sampling consistency and carrier-phase LLI counts. The result and on-disk receipt include `gis.receipt.v2` facts tied to the SHA-256 of `inspection.json`.

## Dev Note

None.

## Model Experience

### RINEX observation inspection

#### What the model sees

`gnss.inspect_observation` accepts only `input_path` and optional `max_epochs`. It returns GPS coverage, available and missing counts, timing and LLI checks. Use `inspectionRef` and `receiptRef` to locate the files saved automatically under `runs/gnss-*`.

#### Token effect

The response size is bounded independently of the file length. The per-code and satellite inventory goes to the inspection file.

#### KV Cache effect

Enabling the bundle adds one tool declaration. Each invocation appends one bounded result to the Session history.

## Known Limitations and Deferred Work

- Compressed, mixed-system, RINEX 3 and RINEX 4 inputs are outside the verified profile. Navigation data, time-system conversion, cleaned observation exports, independent cycle-slip detection, position solving and field accuracy have separate validation requirements.
