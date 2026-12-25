---
description: "Interpret approved Landsat 8 Collection 2 Level-2 product metadata and publish a versioned receipt."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-rs-products

English | [中文](README.zh.md)

## Summary

Interpret approved Landsat 8 Collection 2 Level-2 product metadata and publish a versioned receipt.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

Enable the optional DSH bundle on Linux to register `rs.inspect_landsat_product`. Configure the canonical Session workspace and an allowlist of dataset IDs with MTL JSON paths under `assets/`, SHA-256 digests, source and license. Call the tool with an approved `dataset_ref` and unused `output_name`. The Session workspace must permit writes and contain a real `runs/` directory.

The default profile reads Landsat 8 OLI/TIRS Collection 2 Level-2 L2SP and L2SR, Tier 1 and Tier 2. It checks consistent identity, UTC acquisition and generation timestamps, WRS-2, north-up grids, band roles and Collection 2 scaling. WGS 84 UTM requires an unambiguous hemisphere in the metadata. The Antarctic Polar Stereographic profile requires the declared parameters of EPSG:3031. Grid corners describe pixel centres and grid dimensions come from the MTL. Optional cloud cover preserves percent and represents missing or unassessed values as null. L2SP includes surface-temperature scaling and L2SR declares reflectance only.

Each successful call publishes `runs/<output_name>.json` after local readback. The versioned receipt includes source identity, processing identifiers, seven reflectance bands, applicable surface-temperature metadata, declared QA files and names of unmapped fields. The original metadata remains at its approved reference. Existing receipt names are protected from overwrite. The Linux Host uses Node.js local file access and DSH authorization. Independent coordinate verification uses GDAL and PROJ to check coordinate interpretation.

Set `assetRegistryRoot` to the asset registry directory to enable installed profiles. Use the [bundled profile](src/dataset-profile.json) as the JSON template for a `dataset-profile` pack. Select an installed profile with `profileId` (the root JSON filename without its extension), `profilePack` and the full `assetSnapshotDigest`. Omit these fields to use the digest-pinned defaults. An explicit selection records the snapshot digest and the profile file SHA-256 in the receipt.

The product profile declares Landsat 8 or 9, reflectance band IDs, roles and wavelength intervals, the temperature band and the expected calibration. The original MTL fields and declared filenames must agree with the selected mapping.

## Dev Note

None.

## Model Experience

### Landsat metadata inspection

#### What the model sees

`rs.inspect_landsat_product` receives a registered dataset and returns the product ID, UTC time, CRS, grid, reflectance band roles and scale coefficients, declared temperature availability and receipt reference.

#### Token effect

One admitted declaration and a bounded result with seven short band records enter the model context. The original MTL and full receipt stay in workspace files.

#### KV Cache effect

The tool result appends to Session history. Inspection runs locally without a separate model request.

## Known Limitations and Deferred Work

- The tool interprets JSON metadata and declares raster assets without opening them. Raster identity and per-pixel QA, quantitative reflectance or temperature processing, independent scientific accuracy, other sensors and broader projection profiles require separate validation.
