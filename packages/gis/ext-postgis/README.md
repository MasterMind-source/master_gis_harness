---
description: "Query an approved PostGIS point dataset by radius, nearest distance, or bounding box."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-ext-postgis

English | [中文](README.zh.md)

## Summary

Query an approved PostGIS point dataset by radius, nearest distance, or bounding box.

## Table of Contents

- [Usage](#usage)
- [Deploy and call](#deploy-and-call)
- [Recipe queries](#recipe-queries)
- [Read results](#read-results)
- [Interaction details](#interaction-details)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

This optional Host plugin registers `gis_ext_postgis.query` with `points_within_radius_v1` as the default. The [sandbox runner](../sandbox-runner/README.md) connects the worker to a Unix socket. The peer role `gis_points_reader` reads one approved relation, `gis_harness` database table `gis_approved.points_v1`. The verified Linux runtime is Fedora 43 x86-64, PostgreSQL 18.6, PostGIS 3.6.4, Psycopg 3.2.13 and libpq 18.0.

## Deploy and call

Provision the database and role separately. For Linux bubblewrap, set `socketPath` to the canonical socket outside the writable Session workspace. For OCI, use `container:<64-hex-id>/.s.PGSQL.<port>`. The running `gis-oci-cpu` database role owns a private anonymous local volume at `/pg`. Assign distinct nonzero numeric administrator and query UIDs and map the query UID to the read-only peer. The runner mounts only that volume read-only for the socket. Windows shares and bind-mounted socket paths are rejected.

Configure the dataset reference, relation OID, revision comment, and ordered point digest. The digest is SHA-256 over ascending records of little-endian int64 ID, Float64 X, and Float64 Y. The relation must have a bigint primary key and non-null 2D Point geometry in EPSG:26918, with up to 10,000 rows. Review the dedicated role, schemas, and extension using the example SQL and its exact function grants.

Pass the dataset reference, query ID, SRID 26918, a finite center in easting/northing metres, a positive radius of at most 10,000 metres, a limit of 1–1,000 IDs, and a new output name. The Host must authorize writes to the Session workspace and its `runs` directory. Points exactly on the radius qualify. The result uses ascending decimal int64 strings and reports truncation explicitly.

## Recipe queries

Keep the existing query arguments when selecting a recipe. Set `recipe` to a builtin ID and supply its numeric `params`. Omit all recipe fields for the original radius call.

| Builtin recipe | Additional `params` | Selection and order |
| --- | --- | --- |
| `points_within_radius_v1` | None | Inclusive radius using `center` and `radiusM`, ordered by ID |
| `points_nearest_v1` | None | Inclusive radius using `center` and `radiusM`, ordered by distance then ID |
| `points_bbox_intersects_v1` | `west`, `south`, `east`, `north` | Includes edge points, ordered by ID |
| `points_bbox_within_v1` | `west`, `south`, `east`, `north` | Strict interior, ordered by ID |

Bounding boxes use EPSG:26918 metres and require increasing bounds. Eastings must be within 100,000–900,000 and northings within 0–10,000,000. For these recipes, the tool validates the required `center` and `radiusM` fields for compatibility and uses only the box for selection.

To use an [installed Recipe pack](../asset-registry/README.md), configure `assetRegistryRoot` as the absolute registry root. Pass the root manifest ID as `recipe`, its pack ID as `recipePack`, and its exact `assetSnapshotDigest`. Use `engine: postgis` and one of the builtin IDs as `algorithm` in the version 1 manifest. The pack contains only root JSON manifests. Each manifest declares the template's exact parameters as numbers and can narrow bounds or set defaults. An optional digest on a builtin call must match the shipped catalog.

The Host and worker verify the same snapshot and recipe bytes before dispatch. The worker selects a shipped template, binds values, and checks its result against the approved points. Raw SQL, executable content, and undeclared templates or parameters are refused. Explicit calls include `recipeAlgorithm`, `assetSnapshotDigest`, and `recipeSha256` in the result and receipt.

## Read results

The worker uses one `REPEATABLE READ READ ONLY` transaction for the bound query and the independent check against approved coordinates, then confirms rollback. The plugin atomically publishes `matches.json` and a version 1 receipt with relation, template, snapshot and artifact identity. The receipt contains no socket path or connection credentials.

One request runs at a time. The server applies 3 seconds per statement and 1.8 seconds per lock. The Host gives the request 9 seconds by default. Client address space is limited to 512 MiB and the worker has no network interface beyond loopback. Aborting issues a protocol cancel, verifies settlement and rolls back. An unknown outcome blocks further calls until the deployment is reviewed.

A structured Broker refusal before query admission preserves its capacity report. `REMOTE_STATE_UNKNOWN` stops further calls pending review of the query and rollback. If the query completed but artifact publication failed with `PUBLICATION_FAILED`, inspect the destination before resubmitting.

## Interaction details

### Points within a radius

#### Model-visible content

Stable matching IDs, returned count, truncation, quality status and artifact references.

#### Token impact

Returned IDs are bounded. The receipt is stored as a file.

#### KV-cache impact

The enabled tool schema enters the request header and the result enters ordinary tool-call history.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `gis_ext_postgis.query`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- TCP/TLS and remotely managed credentials require independent verification. Scientific and business applicability are unverified. The keyless SDK replay uses the opt-in socket deployment. [SDK replay](../../../snapshots/sdk/gis-ext-postgis/snapshot.yml)
