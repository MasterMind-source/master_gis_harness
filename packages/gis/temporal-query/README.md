---
description: "Bounded half-open temporal queries over approved local SQLite datasets."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-temporal-query

English | [中文](README.zh.md)

## Summary

Bounded half-open temporal queries over approved local SQLite datasets.

## Table of Contents

- [Usage](#usage)
- [Query contract](#query-contract)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

Enable the optional `gis-temporal-query` entry on a Linux Host with its native local subprocess runtime, system Python with SQLite, and bubblewrap. A Host administrator registers a canonical `workspaceRoot` and up to 64 `datasets` in the entry. Each registration names an ID, workspace-relative `.sqlite` or `.gpkg` path, ordinary table, integer rowid primary key, and approved result fields. Register `timeField` for instant queries or `validFrom` and `validTo` for validity queries. Set `allowOpenEnd: true` only when the source explicitly uses a NULL end for an unbounded validity interval. Calls require a live Session rooted in that workspace.

## Query contract

`temporal.query_features` accepts schema version `1`, the registered dataset ID and fields, a time predicate, a window, and a limit of 1–1000. Supply null for the unused time field selector. Both endpoints require RFC3339 with a known offset and up to six fractional digits. The backend converts inputs and source timestamps to UTC microseconds. For `timestamp_in_window`, the start is inclusive and the end is exclusive. `validity_overlaps` requires a nonempty intersection of half-open intervals and `validity_contains_window` permits equal boundaries. Timezone-free values, ambiguous zero offsets, invalid dates and empty intervals fail the call.

The tool returns the exact total within the configured scan cap, up to one page of projected attributes, the source and page hashes, and UTC window details. Rows sort by UTC start time and integer primary key. IDs and integers outside the JavaScript safe range use decimal strings. Continue with the returned cursor and the same query in the same Session. A changed source hash, filter, Session or plugin instance invalidates the cursor. The page size may change between calls. Data comes from a stable, read-only copy of the approved SQLite file. Use single-file snapshots with rollback journaling and no active sidecar files.

The deployment sets `maxSourceBytes`, `maxRows`, `maxResultBytes`, and `timeoutMs`. Oversized datasets or pages fail with `QUERY_LIMIT_EXCEEDED`. Reduce the page size or register a smaller snapshot. The subprocess runs without network access against a read-only private copy. Cancellation waits for confirmed worker exit. If worker exit cannot be confirmed, the Host retains private staging and refuses later queries until the runtime is inspected. [SDK replay scenario](../../../snapshots/sdk/gis-temporal-query/snapshot.yml)

## Dev Note

None.

## Workflow execution

The SQLite query worker requests one CPU thread. The workflow declaration returns non-spatial feature attributes from the approved source snapshot.

## Model Experience

### Temporal query

#### What the model sees

`temporal.query_features` — The tool schema and a JSON page with result counts, UTC timestamps, approved attributes, source identity and a continuation cursor. The tool reports actionable errors through the native execution result.

#### Token effect

Each query adds one bounded result or error to the conversation. Page size and the deployment byte budget cap returned JSON.

#### KV Cache effect

The stable tool schema joins the enabled tools for the request. Result pages enter normal tool history.

## Known Limitations and Deferred Work

- The first release supports attribute queries over approved local SQLite files. GeoPackage geometry stays outside the returned attributes. Spatial predicates, CRS conversion, artifact publication and PostGIS remain deferred. The Host checks all timestamp rows within the scan cap before returning a page. Query results describe the timestamps supplied by the source.
