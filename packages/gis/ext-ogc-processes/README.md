---
description: "Call a pinned OGC Processes service for an approved CRS84 raster subset."
kind: package-bundle
---

# @deepseek-ai/dsh-gis-ext-ogc-processes

English | [中文](README.zh.md)

## Summary

Call a pinned OGC Processes service for an approved CRS84 raster subset.

## Table of Contents

- [Usage](#usage)
- [Configure and call](#configure-and-call)
- [Read results](#read-results)
- [Interaction details](#interaction-details)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

This optional Host plugin registers `gis_ext_ogc_processes.execute` for OGC API - Processes Part 1 1.0.0. It accepts a synchronous raw GeoTIFF response from the pinned `approved-raster-subset` process on a provisioned loopback HTTPS pygeoapi 0.24.0 endpoint. It has zero GIS plugin dependencies.

## Configure and call

The Host pins the loopback origin, certificate, conformance, OpenAPI and process-description SHA-256 digests. Each deployment specifies the source revision and checksum of a read-only reference GeoTIFF. The service holds its own copy of the approved asset identified by the deployment’s `assetRef`. Only asset identity, CRS84 bbox and fixed execution fields are sent.

Each call requires a current one-use Host approval for the Session, exact bbox and output directory. The request selects the configured endpoint, `approved_raster_subset_v1`, schema revision, asset, `OGC:CRS84`, and `sync`. Use an edge-aligned bbox and a new directory under `runs` in the writable Session workspace. The source is a north-up EPSG:4326 single-band Float32 GeoTIFF with finite data and a fully valid mask. Each subset is limited to 4,096 cells and 2 MiB.

Each deployment maps one asset to one source revision and SHA-256. Issue fresh approvals when changing the source. The durable one-use key covers endpoint, Session and approval ID. The marker and receipt also share a `grantHash` over that key, the versioned request digest, expiration and tool schema digest. Redirects and asynchronous delivery are unsupported. A lost POST response requires reconciliation before any new submission.

## Read results

The adapter verifies the result against the reference raster using offline GDAL 3.11.5. It compares grid, CRS, type, unit, mask and pixel values. It publishes `subset.tif` with a version 1 receipt. An exclusive submission marker in the Host-managed `approvalRoot` consumes each approval before POST. Configure this directory outside the writable Session workspace. If a synchronous response is interrupted after submission, the plugin records an unknown outcome and blocks new calls in the current deployment pending review.

Readback and local publication failures retain the consumed approval marker. Use the sandbox or capacity error to diagnose the local stage and resolve any uncertain submission before obtaining a fresh approval.

## Interaction details

### Approved raster subset

#### Model-visible content

Grid, pixel and byte counts, quality status and artifact references.

#### Token impact

The tool returns a bounded summary. The raster and receipt stay in files.

#### KV-cache impact

The enabled tool schema joins the request header. The result becomes ordinary tool-call history.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `gis_ext_ogc_processes.execute`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- The verified variant is loopback HTTPS and synchronous execution. External endpoint approval, credentials, asynchronous jobs, server-side Dismiss and WPS require separate verification. Scientific and business applicability are unverified. [SDK replay](../../../snapshots/sdk/gis-ext-ogc-processes/snapshot.yml)
