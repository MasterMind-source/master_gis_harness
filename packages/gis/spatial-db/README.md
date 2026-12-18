---
description: "Host-approved read-only GeoPackage attribute queries."
kind: package-bundle
---

# GIS Spatial Database

English | [中文](README.zh.md)

## Summary

Query host-approved local GeoPackages through one fixed, read-only attribute-query tool. The tool returns typed rows, source identity and a new JSON artifact; it never accepts a path, SQL, or database connection from the model.

## Table of Contents

- [Deployment](#deployment)
- [Behavior](#behavior)
- [Deployment exception](#deployment-exception)
- [Interaction details](#interaction-details)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Deployment

The host supplies absolute paths to system Python with GDAL/OGR, bubblewrap, an immutable deployment catalog, the authorized workspace root, a source root, and a timeout no greater than 30 seconds. The plugin refuses registration unless bubblewrap can start isolated Python and the GPKG driver imports. Linux is required. Catalog files and source datasets are trusted deployment inputs; changes to the catalog are administrator-authorized capability changes, not user permission prompts.

```yaml
- id: gis-spatial-db
  name: '@deepseek-ai/dsh-gis-spatial-db'
  config:
    python: /usr/bin/python3
    bubblewrap: /usr/bin/bwrap
    catalog: /etc/gis-harness/spatial-db/catalog.json
    workspaceRoot: /srv/gis/workspaces
    runtimeRoot: /srv/gis/approved-data
    timeoutMs: 30000
```

The catalog maps dataset and layer references to a relative `.gpkg` path, SHA-256, revision, authorized Native Session IDs, integer primary key, and typed column allowlist. Keep it administrator-owned and readable only by the service account. The host must provision compatible GDAL/OGR Python bindings, SQLite, PROJ resources and bubblewrap. Fedora verification used Python 3.14.5, GDAL 3.11.5, bubblewrap 0.11.0; dynamic dependencies follow system RPM licensing and are not bundled or redistributed. Python and GDAL RPMs report Python-2.0.1 and MIT package licenses, respectively; this is package metadata, not legal clearance.

## Behavior

The published tool is `gis_spatial_db.query`; `gis-schema-clean` remains the sole `dataset.inspect` owner, and this plugin does not register a PostGIS or arbitrary-SQL tool. Catalog approval is host trust, not an impersonation of `dataset.inspect` or a model-granted permission. One managed worker runs in isolated user, mount, network, IPC and PID namespaces with no host root bind. It sees read-only `/usr`, a read-only approved-source snapshot, a read-only backend file and private writable staging. Unsupported platforms and missing sandbox or GDAL dependencies fail before tool registration.

The host pins workspace and source directory descriptors without following symlinks, snapshots a bounded source, and verifies its SHA-256 before execution. `is_null` omits `value`; comparisons take one scalar; `in` takes 1–50 scalars. The backend binds values to a fixed SQLite query, opens the snapshot read-only, and validates result identity, types, rows, QC and artifact hash before publishing. Output filenames are new ASCII `.json` names in the authenticated Session workspace and use exclusive creation; failure removes only a partial file created by that call. Cancellation and disposal terminate and join the managed process before staging cleanup.

Output rows retain NULL and represent signed 64-bit integers as decimal strings. Results sort by the approved integer key, return at most 500 rows, and mark truncation using one extra row. The output schema is closed; dynamic row and column keys are checked against the request and approved catalog before publication.

The query accepts bounded feature GeoPackages without a spatial index or with the complete stock GDAL 3.11.5 `gpkg_rtree_index` schema. The extension declaration, RTree table, three shadow tables and seven triggers must match the stock definitions for the declared geometry column and integer key. The query does not use the spatial index. Other extensions, virtual tables, views, and undeclared, incomplete or modified RTree objects are rejected before GDAL opens the file.

## Deployment exception

This Linux evaluation uses external Fedora RPMs instead of mode B's bundled dependency closure: Python 3.14.5-1.fc43 (Python-2.0.1), gdal-libs/python3-gdal 3.11.5-1.fc43 (MIT), and bubblewrap 0.11.0-2.fc43 (LGPL-2.0-or-later). This exception requires explicit deployment approval and is not a portable, self-contained release. `pnpm pack` normalizes workspace ranges in the packed manifest, but unpublished DSH dependency versions prevent an offline npm installation; the gate extracts exact tarball production files into an isolated node_modules projection and reports this separately, not as package-manager install acceptance.

## Interaction details

The model sees one query tool and bounded rows with a receipt. Input patterns and bounds are documented on parameters and enforced at the runtime boundary because the DSH author-schema DSL has no min/max/pattern keywords. No additional system prompt or hidden model call is added; returned rows consume normal tool-result context.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `gis_spatial_db.query`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- The current GDAL process requires a 768 MiB virtual-address-space ceiling on the measured Fedora build: a 256 MiB `RLIMIT_AS` prevents `libgdal.so.37` from mapping. A real isolated preflight imports GDAL and verifies the configured ceiling. This exceeds the design's proposed 256 MiB budget and requires deployment review; RSS during preflight is reported by the worker.
- This is Linux/bubblewrap-only. SELinux policy integration, Fedora release support policy, SBOM/license closure, Windows, and scientific/numeric suitability are unverified.
- The sandbox exposes read-only `/usr`, not the workspace, catalog or other home directories. Temporary execution and published output remain separate host-owned stages.
- PostGIS remains with the internal `gis-ext-postgis` provider; no remote connection is introduced here. `mcp-geopackage-sql` remains deferred. Scientific validity is `UNVERIFIED`.
- The pack contains DSH workspace dependency declarations and requires a DSH workspace for dependency resolution; direct public-registry installation is not verified.
