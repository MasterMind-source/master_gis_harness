---
description: "Prepare an offline local WebGL viewer for an approved static GLB."
kind: package-bundle
---

# Offline 3D viewer

English | [中文](README.zh.md)

## Summary

Prepare an offline local WebGL viewer for an approved static GLB.

## Table of Contents

- [Usage](#usage)
- [Deploy and invoke](#deploy-and-invoke)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

`gis-3d-web@0.1.0` registers `three_d.web.prepare_viewer`. It builds a self-contained WebGL2 HTML file for an approved static GLB. In the browser, orbit or zoom the model, reset the view, pick a surface and download the pick event. GIS plugin package, tool and service dependencies are zero.

## Deploy and invoke

Use DSH 0.2.2-rc.1 with native Session, tools, sandbox policy and local subprocess services. The tested host uses Fedora x86-64, CPython 3.14, Bubblewrap and GNU coreutils. The browser runtime embeds Three.js r180 and its MIT notice. The generated HTML opens directly from disk without a server.

Set optional `bwrapPath`, `pythonPath` and `mvPath` in the plugin config to select normalized absolute executable paths. Bubblewrap reads `GIS_3D_WEB_BWRAP` then `GIS_BWRAP_BIN` when its config field is absent. Python reads `GIS_3D_WEB_PYTHON` then `GIS_BACKEND_PYTHON` when its config field is absent. Defaults are `/usr/bin/bwrap`, `/usr/bin/python3` and `/usr/bin/mv`. The Python binary runs with the libraries available under the sandbox's read-only `/usr`. An unusable override prevents tool registration.

Set a canonical absolute `workspaceRoot` and `inputs` approvals. Each approval gives a local `assets/*.glb` path, lowercase `sha256`, stable `objectId`, `frameId` of the form `LOCAL:name`, three local `originM` coordinates in metres, `source`, `sourceVersion`, `terms`, `attribution` and `allowPreviewCopy`. A writable Session and an existing `runs/` directory are required. Explicit copy approval covers embedding the model in the output document.

```json
{"schema_version":"1","model_ref":"assets/structure.glb","model_sha256":"<64 lowercase hex digits>","output_dir":"runs/structure-viewer"}
```

Open `viewer.html` in a WebGL2 browser. Drag to orbit, scroll to zoom, or use the camera buttons. Click a model surface and choose **Download pick event**. The event carries the source SHA-256, model ID, DSH call and Session, and hit coordinates in the declared unreferenced Z-up metre frame. Set `inputs[].upAxis` from the model receipt. Standard glTF defaults to `Y`. For `three_d.convert_surface`, specify `Z` so the viewer rotates east, north and height into the Y-up rendering frame. The viewer rotates the picked point to Z-up and adds the approved local origin when exporting. The package can be moved as a single HTML file, including its unchanged embedded model bytes.

The profile supports up to 4 MiB input, 100,000 vertex records, 100,000 triangles and one static mesh. The source must use an embedded binary buffer with no remote references. Read `summary.json` and `receipt.json` to verify the generated package. Preparation cancellation waits for the worker to exit. `OUTPUT_COMMITTED` points to the receipt when publication completed before cancellation settled.

The summary reports decoded bounds after GLB node transforms, up-axis conversion and the approved local origin. Preparation checks the exact JSON payload embedded in the generated HTML. WebGL2 execution requires a browser.

The tool returns `evidence` and records its `gis.receipt.v2` fields in `receipt.json`. Each measurement references the SHA-256 of the primary artifact. The worker requests one CPU thread through the resource broker.

## Dev Note

None.

## Model Experience

### Offline WebGL viewer

#### What the model sees

`three_d.web.prepare_viewer` returns the approved object ID, local frame, geometry counts, and references to the offline viewer and receipt. Browser interactions remain local to the viewer and its downloaded event file.

#### Token effect

The response has bounded metadata. Embedded GLB and rendered pixels stay in the artifact.

#### KV Cache effect

Enabling the bundle adds one tool declaration. A preparation call appends one bounded summary to Session history.

## Known Limitations and Deferred Work

- This release supports a single untextured, static, self-contained GLB in a local frame. Terrain, 3D Tiles streaming, geographic coordinate transformation, model editing, texture and compression extensions, measurement accuracy and external event delivery remain outside this profile.
