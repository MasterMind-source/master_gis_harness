# GIS business regressions

English | [中文](README.zh.md)

Run NYC subway flood screening and the Raleigh terrain, hydrology, cartography, and ZIP workflow against a built Harness checkout. The runners use Bubblewrap with a read-only filesystem, a writable run directory, and an isolated network namespace.

## Prerequisites

Use Linux with Bubblewrap, Node.js 24.9 or newer, npm, jq, and Fontconfig with a Chinese-capable font. The reference deployment uses system Python with GDAL 3.11.5, QGIS 3.44.12-Solothurn, NumPy, Matplotlib, Pillow, and GRASS 8.4.1. Install the host workspace dependencies and build its artifacts for the revision under test. Each run packs the built GIS plugins, GIS workbench policy and Raleigh job controller offline. Remaining workspace peers resolve from the host checkout’s source.

## Stage and run

Use [the dataset manifest](datasets.manifest.json) to stage the five exact snapshots under an external data directory. Retain the `nyc/` and `raleigh/` prefixes. Official query URLs and PFIRM assembly details are in the manifest. If an upstream query now serves different bytes, use a preserved copy of the pinned snapshot. The runner verifies byte counts and SHA-256 before preparing fixtures.

Run from the target checkout with a fresh output directory outside the repository.

```sh
scripts/gis-regression/run-all.sh --host "$PWD" \
  --data-dir "$GIS_REGRESSION_DATA_DIR" \
  --output-dir "$GIS_REGRESSION_OUTPUT_DIR"
```

The host defaults to the checkout containing the scripts. Data and output flags default to the corresponding environment variables in the example. `run-nyc-flood.sh` runs NYC alone. `run-raleigh-workbench.sh` prepares a fresh NYC preview first and then runs Raleigh.

For PySheds, provide `--flow-python /path/to/venv/bin/python3` or set `GIS_FLOW_PYTHON` to an interpreter with PySheds 0.5 and GDAL. Otherwise the runner creates an isolated venv from the pinned unpacked uv wheels. Set `GIS_UV_WHEEL_CACHE` to override the cache location. Its default is `uv/wheels-v6/pypi` below `XDG_CACHE_HOME` or `$HOME/.cache`.

## Read the evidence

The output contains the host revision, command list, dataset checks, npm tarball hashes, tool receipts, and artifacts. Read `nyc/evidence/business-readback.json`, `nyc/evidence/web-layer-derivation.json`, and `raleigh/independent-qc.json` for independent verification. Raleigh requires both PySheds tools and retains evidence for the expected geographic CRS and full DEM flow refusals.
