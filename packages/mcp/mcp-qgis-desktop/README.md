---
description: "Policy-controlled GIS MCP client connector."
kind: package-reference
---

# QGIS MCP connector

English | [中文](README.zh.md)

## Summary

Inspect and edit a QGIS project through explicitly authorized MCP methods.

## Table of Contents

- [Usage](#usage)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

Mount the connector with the Cordis tool registry, an absolute stdio executable and working directory, reviewed schema pins, tool descriptions, an instructions policy, and an exact resource URI allowlist. Configure `routeRevisions` by raw MCP tool name and bind each tool to the authorized Session, provider, and canonical resource through `mountRoutePolicy`. Calls without a current binding fail with `ROUTE_DENIED`. Deployments using Streamable HTTP must migrate to a trusted stdio adapter before mounting this connector.

The route table keeps tokens and unknown outcomes for one host process. Reconcile a write using a trusted target readback before releasing the target for another write.

The PostGIS and GeoServer service templates supply their own fixed authorizers. PostGIS admits named layer reads. GeoServer requires an active publish route, exact target and write token. The ingestion tool copies a pinned GeoPackage into its authorized Session and returns a versioned native receipt. Preview checks the persisted call and result against the Session, output path and SHA-256. Ingestion grants no delivery permission.

Use [`createQgisDesktopProtocol`](src/protocol.ts) to bind a desktop backend to one authenticated endpoint, Session and project. The version 1 envelope covers project inspection, opening, saving and revisions, layer operations, QML, SLD and basic symbology, layout metadata and export, and feature selection. Requests and replies use the same method names as the registered MCP tools.

Pass `revision`, `layerId` and `dataDigest` with selection requests. Set accepts one `fid` or an array of `fids`. Replies carry the checked identity and selected IDs. Use decimal strings for IDs outside the JavaScript safe integer range. The backend must enforce revision, data and path checks at the operation on its Qt thread. An unknown mutation outcome requires trusted project readback before replacing the dispatcher.

## Dev Note

None.

## Model Experience

### Session context

#### What the model sees

`@deepseek-ai/dsh-mcp-qgis-desktop` supplies host functionality. Its caller controls what reaches the model.

#### Token effect

Only material included by the caller contributes tokens.

#### KV Cache effect

Cache reuse depends on the caller’s request prefix.

## Known Limitations and Deferred Work

- The protocol requires a project-owning desktop backend. The connector admits its methods and checks their arguments and replies.
