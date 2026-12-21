---
kind: upgrade-guide
description: GIS conversion requires a manifest measured with the current worker runtime settings.
---

# Recreate the GIS conversion runtime manifest

English | [中文](guide.zh.md)

## Change

GIS conversion verifies the driver registry and loaded libraries against `runtimeManifest`. Manifests measured with a different driver registry or FlexiBLAS backend fail validation with `VERSION_UNSUPPORTED`.

## Migration

1. Use the configured Python interpreter with `-I -B` and run the updated package’s `lib/runtime.py --output` with a new absolute manifest path. [GIS conversion](../../../../packages/gis/io-convert/README.md)
2. Run `lib/runtime.py --verify` against the new path. Set `runtimeManifest` to that path in the GIS conversion configuration.
3. Convert a complete Shapefile to a new destination and check that the receipt identifies the output GeoPackage.
