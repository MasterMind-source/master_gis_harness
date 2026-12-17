---
description: "Validate and collect an approved Earth Engine GeoTIFF export in an isolated DSH profile."
kind: "package-bundle"
---

# Earth Engine image export contract

English | [中文](README.zh.md)

## Summary

This offline candidate implements request validation, operation recovery and local artifact collection for the `image_export_v1` template. It resolves approved assets, bands, AOI, grid, destination, local output and policy revisions. It has zero GIS plugin package, tool and service dependencies.

## Table of Contents

- [Profile and recovery](#profile-and-recovery)
- [Local artifact collection](#local-artifact-collection)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

<a id="profile-and-recovery"></a>
## Profile and recovery

Install or remove the candidate archive using the native DSH profile plugin manager. The profile layer is disabled by default. The library creates a transport plan only after matching an already verified host grant. Its recovery functions use the DSH Session event catalog and native persistence API. A host with the Earth Engine event declaration must durably store and read back the intent before invoking the injected transport. If submission ends without a verified operation identity, later attempts require explicit recovery. Reconciliation queries the stored operation, and a cancellation request remains unconfirmed until a matching terminal operation is read.

The initial contract permits a fixed north-up EPSG:4326 grid with bounds exactly matching the requested CRS84 AOI. It estimates an upper bound for sample and mask bytes and checks the configured pixel and byte limits. Cloud costs require a separate policy. The SDK transport probe uses an isolated, local HTTP recorder with no credentials and no network access.

<a id="local-artifact-collection"></a>
## Local artifact collection

The host calls `collectImageExport` with the original request after a matching remote success is durable. The storage transport lists a complete single-object result under the approved prefix, checkpoints the selection digest in the Session, then reads bounded ranges with both the selected generation and a generation-match precondition. Each reply must match the selected object, byte range and total length. The collector checks the Storage CRC32C and records a local SHA-256.

The host supplies the Session workspace, native local subprocess provider, pinned Python with GDAL, bubblewrap and explicit byte and time limits. The Linux backend reads only a staged GeoTIFF with internal georeferencing. The approved catalog binds band descriptions, sample types, units, scale, offset and a finite NoData value or an internal dataset mask. QC compares CRS, axis mapping, pixel interpretation, affine and dimensions, then reads each band and records finite valid pixel counts.

The workspace's existing `runs` directory must be owned by the host user and protected against writes by other users. A successful collection publishes the TIFF and receipt together using Linux `renameat2` with `RENAME_NOREPLACE`. The host checkpoints the receipt digest before renaming the directory and records publication after reading both files back. If the publication response is lost, a retry verifies the published files against the prepared digest and completes the publication checkpoint locally. A target conflict leaves the existing directory intact. A confirmed failure before publication clears private staging. `RECOVERY_REQUIRED` reports a local outcome that needs reconciliation before retry.

<a id="model-experience"></a>
## Model Experience

### Offline candidate

#### What the model sees

The planned `gis_ext_earth_engine.export_image` tool stays out of the model inventory while the candidate is disabled.

#### Token effect

The disabled bundle adds no tool or result tokens.

#### KV Cache effect

The disabled bundle does not change the model's tool declaration prefix.

## Known Limitations and Deferred Work
<a id="known-limitations-and-deferred-work"></a>

- Activation awaits the host credential and authorization bridge, Cloud project, approved asset and export scope, and cost approval.
- Offline tests use local transport substitutes and synthetic GeoTIFFs. The collection contract covers one whole-image TIFF on the approved EPSG:4326 grid. Cloud delivery, real asset content, sharded TIFFs, alpha or external masks, and operation success after a cancellation request remain outside this offline acceptance.

<a id="dev-note"></a>
### Dev Note

Review both native Session checkpoint compatibility and local receipt recovery before changing the on-disk collection contract.
