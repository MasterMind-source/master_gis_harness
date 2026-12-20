---
description: "Adjust an authorized one-dimensional leveling network with GNU Gama."
kind: package-bundle
---

# Fixed-datum leveling adjustment

English | [中文](README.zh.md)

## Summary

Adjust an authorized one-dimensional leveling network with GNU Gama.

## Table of Contents

- [Usage](#usage)
- [Deploy and invoke](#deploy-and-invoke)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

For a closed traverse, pass only `composite` with one approved JSON path in `inputs` and a new `runs/*.json` in `output`. Each ordered entry in `legs` gives `eastM`, `northM`, `riseM` and `interiorDeg`. Set `linearToleranceM`, `angularToleranceArcsec` and `elevationToleranceM` in `options`. The card compares absolute misclosures with inclusive tolerances before any adjustment.

The following reference includes deployment and verification details.

`gis-survey-adjustment@0.1.0` registers `survey.adjust_network` for a one-dimensional, redundant leveling network with one hard fixed height. GIS plugin package, tool and service dependencies are zero.

## Deploy and invoke

Install the package in DSH 0.2.2-rc.1 with native Session, tools, sandbox policy and local subprocess services. Provision `gama-local` 2.33 separately from the signed GNU source archive or a trusted local build. The plugin distribution contains the MIT adapter and Python parser. GNU Gama is GPL-3.0-or-later and runs as an independent CLI. The tested variant uses Fedora 43 x86-64, GCC 15.3.1 with GNU libstdc++, system Expat 2.8.1, CPython 3.14.5, Bubblewrap and GNU coreutils 9.7. [GNU source and signature](https://ftp.gnu.org/gnu/gama/)

Enable the bundle with canonical absolute `workspaceRoot`, canonical absolute `backendPath`, `backendSha256` and an `inputs` array. Each approval has `path`, lowercase `sha256`, `source`, `sourceVersion`, `license`, `verticalDatum` and `heightType` (`LOCAL` or `ORTHOMETRIC`). Deployment supplies and is responsible for those source history and vertical reference declarations. The tool uses the local file and verifies its digest each time. Create a real `runs/` directory in that workspace and permit Session writes.

```json
{"input":"assets/stroner-levelling-a.gkf","output":"runs/leveling"}
```

The UTF-8 GKF input uses the GNU Gama local namespace, one point fixed by `fix="z"` with explicit height and unknown points marked `adj="z"`. Each directed `dh` has metre value `H_to − H_from` and either positive `stdev` in millimetres or positive `dist` in kilometres. For section length the adapter records and applies `sigma-apr × sqrt(dist)` in millimetres. The file declares `sigma-apr`, `sigma-act="apriori"`, `conf-pr="0.95"` and the source `tol-abs` in millimetres. Gama must retain every observation. The adapter accepts independent observations and a connected network with positive degrees of freedom. It rejects correlated input, mixed observation types, free networks and mixed datum declarations within GKF.

The result directory contains `summary.json`, detailed `adjustment.json`, normalized `normalized.gkf`, Gama's `gama.xml` and a versioned `receipt.json` that binds outputs and input fingerprints. Residuals use adjusted minus observed in metres. The covariance gives upper rows in square metres in explicit point order, scaled by the a priori weights. The fixed height is a hard constraint with no estimated variance. Gama's two-sided 95% consistency test compares the observed unit-weight standard deviation to the declared value. A failing test is reported with the solved values and requires review. Statistical agreement does not establish surveyed accuracy, benchmark stability or fitness for legal deliverables.

The input budget is 1 MiB, 256 points and 4,096 observations. The calculation uses an offline process namespace and a 15-second limit before publication. Cancellation waits for the worker to stop and preserves existing output directories. `OUTCOME_UNKNOWN` requires workspace inspection and blocks further calls in that plugin instance. `OUTPUT_COMMITTED` identifies a receipt when cancellation races successful publication.

The native leveling result checks the staged table against the solved heights, observation weights, residual sums and covariance rows before publication. Its `gis.receipt.v2` facts bind to the SHA-256 of `adjustment.json`, which includes the declared height type and datum.

## Dev Note

None.

## Model Experience

### Leveling adjustment

#### What the model sees

`survey.adjust_network` takes an approved input path and new output directory. It returns the declared vertical datum, counts, degrees of freedom, weighted residual and global test statistics, and references to the detailed adjustment and receipt.

#### Token effect

The response size stays bounded as the network grows. Heights, observations and covariance entries are stored in the detailed adjustment file.

#### KV Cache effect

Enabling the bundle adds one tool declaration. Each invocation appends a bounded result to the Session history.

## Known Limitations and Deferred Work

- Availability depends on the active profile and its workspace permissions.
