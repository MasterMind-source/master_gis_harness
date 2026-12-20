---
description: "Clean exact duplicate vertices and zero-area faces from approved triangle OBJ meshes."
kind: package-bundle
---

# Exact triangle mesh cleanup

English | [中文](README.zh.md)

## Summary

Clean exact duplicate vertices and zero-area faces from approved triangle OBJ meshes.

## Table of Contents

- [Usage](#usage)
- [Deploy and invoke](#deploy-and-invoke)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

`gis-3d-modeling@0.1.0` registers `mesh.clean_triangles` for approved geometry-only Wavefront OBJ. It merges vertices with identical XYZ, removes repeated-index and collinear triangles, and reports edge incidence. It has zero GIS plugin package, tool and service dependencies.

## Deploy and invoke

Use DSH 0.2.2-rc.1 with native Session, tools, sandbox policy and local subprocess services. The tested platform is Fedora 43 x86-64 with CPython 3.14, Bubblewrap and GNU coreutils. The worker uses the Python standard library and runs offline under Bubblewrap.

Enable the bundle with a canonical absolute `workspaceRoot` and `inputs` approvals. Each approval supplies the local asset `path`, lowercase `sha256`, `source`, `sourceVersion`, `terms`, `coordinateFrame` and `coordinateUnit`. Use `UNSPECIFIED` where the approved source lacks coordinate metadata. The path and hash bind the approved file bytes. The Session needs workspace writes and a real `runs/` directory.

```json
{"input":"assets/site.obj","output":"runs/site-clean"}
```

The OBJ subset accepts UTF-8 comments, one optional object name before vertices, three decimal XYZ fields per `v` record, and positive one-based triangle references per `f` record. Vertices precede faces and the coordinates have up to nine fractional digits and absolute values up to 1,000,000,000. The profile accepts up to 50,000 vertices and 50,000 faces in 4 MiB. Exact matches retain the first vertex in file order. Surviving face order and winding, unreferenced unique vertices, and coincident nondegenerate faces are preserved.

Read `mesh.obj`, `summary.json` and `receipt.json` in the new run directory. Boundary, nonmanifold and same-direction shared edges are counted over surviving faces before and after welding. Coordinate frame and unit are copied from the deployment approval. Cancellation waits for worker exit. `OUTPUT_COMMITTED` points to the receipt when cancellation races publication. `OUTCOME_UNKNOWN` blocks the instance pending review.

The worker reopens the OBJ and checks its exact decimal vertices and remapped face indices. The summary includes vertex bounds in the approved source units.

The tool returns `evidence` and records its `gis.receipt.v2` fields in `receipt.json`. Each measurement references the SHA-256 of the primary artifact. The worker requests one CPU thread through the resource broker.

## Dev Note

None.

## Model Experience

### Triangle cleanup

#### What the model sees

`mesh.clean_triangles` returns input and output counts, removal counts, edge incidence before and after welding, and references to the mesh, summary and receipt.

#### Token effect

The result size stays bounded as the mesh grows. Vertex and face records are stored in the OBJ product.

#### KV Cache effect

Enabling the bundle adds one tool declaration. Each invocation appends one bounded summary to Session history.

## Known Limitations and Deferred Work

- The first release covers a single geometry-only triangle mesh. Normals, UVs, materials, negative references, mixed objects, polygons and scientific notation are outside its input profile. It does not close holes, remove nonmanifold edges, infer georeferencing, validate self-intersections, simplify, generate LOD or establish survey accuracy.
