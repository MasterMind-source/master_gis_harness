---
kind: upgrade-guide
description: Five GIS adapters require sandbox runtime paths and a host Python interpreter.
---

# Configure the GIS sandbox

English | [中文](guide.zh.md)

## Change

The coordinate, vector geometry, spectral, QGIS Processing and PDAL adapters use the [shared runner](../../../../packages/gis/sandbox-runner/README.md). A Python executable or QGIS installation outside the compute environment is no longer available to workers. The host requires Python with SQLite support.

The OCI runner previously passed through a POSIX host user's UID and GID even when either was zero. It now refuses those launches with `OCI_NON_ROOT_REQUIRED`.

Vector geometry worker refusals use the shared sandbox diagnostic codes. For example, invalid parameters report `INVALID_INPUT`, planar operations on geographic data report `CRS_GEOGRAPHIC_UNSUPPORTED`, and independent readback disagreement reports `QC_FAILED`.

## Migration

1. Provide Python 3.13 or later on the host. Set `GIS_HOST_PYTHON` to its absolute path when the system interpreter differs.
2. Set `GIS_SANDBOX_MODE=L1_BWRAP` on Linux or select `L1_OCI` and provision the local `gis-oci-cpu` image. Set `GIS_OCI_ENGINE=podman` to use Podman in place of Docker.
3. In the profile’s `cordis.patch.yml`, keep `workspaceRoot` on the host. Where applicable, set `python` to `/usr/bin/python3`, `projDatabase` to `/usr/share/proj/proj.db` and `executable` to `/usr/bin/qgis_process`. Remove the optional `bubblewrap` override. Pin binary and library digests from the selected environment.
4. For OCI on POSIX hosts, start the GIS host under an account with nonzero results from `id -u` and `id -g`. Give that account access to the configured workspace and container engine.
5. Run an approved sample with a fresh destination. Verify the output hash against the receipt and confirm that repeating the same call leaves the destination unchanged.
6. If your client handles vector geometry errors, use the sandbox codes in `error.info.code`. Check a refusal with an invalid buffer segment count and confirm it reports `INVALID_INPUT`.
