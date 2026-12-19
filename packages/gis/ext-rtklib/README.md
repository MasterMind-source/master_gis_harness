---
description: "Run approved offline GPS positioning and solution exports with RTKLIB."
kind: package-bundle
---

# Offline RTKLIB single-point positioning

English | [中文](README.zh.md)

## Summary

Run approved offline GPS positioning and solution exports with RTKLIB.

## Table of Contents

- [Usage](#usage)
- [Deploy and invoke](#deploy-and-invoke)
- [Recipe selection](#recipe-selection)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

`gis-ext-rtklib@0.1.0` registers `ext.rtklib.submit`. This call runs synchronously through the native DSH Session and publishes a raw RTKLIB solution, per-epoch JSON and a versioned receipt.

## Deploy and invoke

Install the package in DSH 0.2.2-rc.1 with native Session, tools, sandbox policy and local subprocess services. Provision the audited Linux x86-64 `rnx2rtkp` build from official RTKLIB `v2.4.3-b34`, commit `180043ee24b6d2b168f98b64be15f69d50046b1a`. The plugin verifies binary SHA-256 `bc22e5f2b8ca860842f6faa461cc3db8bc704097bcb7ac8eb65c6e46af4690ba`. The build uses Fedora 43 GCC 15.3.1, `-std=gnu11 -O2 -DNFREQ=3 -DNEXOBS=0`, system glibc and libm. Runtime uses CPython 3.14, Bubblewrap and GNU coreutils. The MIT plugin distribution excludes the separately provisioned BSD-2-Clause binary. [RTKLIB source and license](https://github.com/tomojitakasu/RTKLIB/tree/v2.4.3-b34)

Enable with canonical absolute `workspaceRoot`, canonical absolute `backendPath` and a `datasets` array. Each entry has `id`, `station`, `source`, `sourceVersion`, `terms`, and `observation` and `navigation` objects with a relative `path` under `assets/` and lowercase `sha256`. Approve a specific OBS/NAV pair in deployment. Create `runs/` and enable Session workspace writes.

```json
{"dataset":"gsi-0759","output":"runs/gsi-single"}
```

The default profile uses plain GPS RINEX 2.10, explicit GPST, L1 C1 pseudorange, broadcast ephemerides and ionosphere correction, Saastamoinen troposphere and a 15-degree elevation mask. The observation header may carry L1, L2 and P2 fields alongside C1. The fixed solution uses C1 only. Satellite lists fit one epoch header line. Each input is limited to 4 MiB, with at most 4,096 observation epochs within 24 hours and 4,096 NAV records. The sandbox has a 15-second pre-publication deadline, CPU and memory limits, and no network.

The native `solution.pos`, parsed `positions.json`, `summary.json`, effective `gps-single.conf` and `receipt.json` are published together. Positions use ECEF X, Y, Z in metres and GPST timestamps. `covarianceM2` lists xx, yy, zz, xy, yz, zx from RTKLIB's rounded standard deviations and signed square roots of cross-covariances. Each solution timestamp must match a unique observation timestamp within 50 ms. Both timestamps are recorded when the solver applies receiver clock corrections. The output preserves unsolved observation epochs and RTKLIB's quality code 5. It records frame realization and antenna reference point as unverified. Existing run directories are protected. Cancellation waits for the worker to stop. `OUTPUT_COMMITTED` identifies a published receipt if cancellation races publication, and `OUTCOME_UNKNOWN` blocks further calls in that plugin instance pending inspection.

<a id="recipe-selection"></a>
## Recipe selection

Select `static` or `kinematic` for differential positioning. Register a distinct `baseObservation` with the same path and SHA-256 fields as the rover observation. Both inputs require GPS L1 phase and overlapping observations. The base header supplies its approximate ECEF position. Choose `quality_summary` for a single-point solution quality report or `kml_export` for a KML geometry derived from the checked ECEF coordinates.

Send `recipeId`, the builtin `assetSnapshotDigest` shown in the tool definition and optional `parameters`. For a pack, configure `assetRegistryRoot` and provide the asset registry peer. Use the pack recipe ID and its exact snapshot SHA-256. The Host and worker verify that revision independently. Packs can set defaults and bounds for declared operations, and each value must satisfy the adapter limits. The receipt records the recipe ID, recipe hash and snapshot digest.

## Dev Note

None.

## Model Experience

### GPS single-point solution

#### What the model sees

`ext.rtklib.submit` returns the approved pair ID, the backend profile, epoch and satellite counts, the first ECEF vector, and references to per-epoch files and a receipt.

#### Token effect

The response size stays bounded as the observation file grows. Individual coordinate and covariance records stay in the artifacts.

#### KV Cache effect

Enabling the bundle adds one declaration. Each invocation appends one bounded tool result to Session history.

## Known Limitations and Deferred Work

- Receiver antenna calibration, precise frame realization, field accuracy, additional RINEX versions and constellations, PPP, real-time streams and durable background jobs require separate validation. Treat published solutions as exploratory results.
