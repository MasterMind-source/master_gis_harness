---
description: "Query a vetted PostGIS point dataset within a fixed projected radius."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-ext-postgis

English | [中文](README.zh.md)

## Summary

Query a vetted PostGIS point dataset within a fixed projected radius.

## Table of Contents

- [Usage](#usage)
- [Deploy and call](#deploy-and-call)
- [Read results](#read-results)
- [Interaction details](#interaction-details)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

This optional Host plugin registers `gis_ext_postgis.query` for the fixed `points_within_radius_v1` query. The [sandbox runner](../sandbox-runner/README.md) connects the worker to a Unix socket. The peer role `gis_points_reader` reads one approved relation, `gis_harness` database table `gis_approved.points_v1`. The verified Linux runtime is Fedora 43 x86-64, PostgreSQL 18.6, PostGIS 3.6.4, Psycopg 3.2.13 and libpq 18.0.

## Deploy and call

Provision the database and role separately. For Linux bubblewrap, set `socketPath` to the canonical socket outside the writable Session workspace. For OCI, use `container:<64-hex-id>/.s.PGSQL.<port>`. The running `gis-oci-cpu` database role owns a private anonymous local volume at `/pg`. Assign distinct nonzero numeric administrator and query UIDs and map the query UID to the read-only peer. The runner mounts only that volume read-only for the socket. Windows shares and bind-mounted socket paths are rejected.

Configure the dataset reference, relation OID, revision comment, and ordered point digest. The digest is SHA-256 over ascending records of little-endian int64 ID, Float64 X, and Float64 Y. The relation must have a bigint primary key and non-null 2D Point geometry in EPSG:26918, with up to 10,000 rows. Review the dedicated role, schemas, and extension using the fixture SQL and its exact function grants.

Pass the dataset reference, query ID, SRID 26918, a finite center in easting/northing metres, a positive radius of at most 10,000 metres, a limit of 1–1,000 IDs, and a new output name. The Host must authorize writes to the Session workspace and its `runs` directory. Points exactly on the radius qualify. The result uses ascending decimal int64 strings and reports truncation explicitly.

## Read results

The worker uses one `REPEATABLE READ READ ONLY` transaction for the bound query and the independent distance check, then confirms rollback. The plugin atomically publishes `matches.json` and a version 1 receipt with relation, template, snapshot and artifact identity. The receipt contains no socket path or connection credentials.

One request runs at a time. The server applies 3 seconds per statement and 1.8 seconds per lock. The Host gives the request 9 seconds by default. Client address space is limited to 512 MiB and the worker has no network interface beyond loopback. Aborting issues a protocol cancel, verifies settlement and rolls back. An unknown outcome blocks further calls until the deployment is reviewed.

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

- TCP/TLS and remotely managed credentials require separate verification. Scientific and business applicability are unverified. The keyless SDK replay uses the opt-in socket deployment. [SDK replay](../../../snapshots/sdk/gis-ext-postgis/snapshot.yml)
