# Controlled classification runtime

This package is the `gis-raster-classification` implementation of the single native tool `raster.classify_regions`. It is disabled by default in `cordis.patch.yml`; a deployment must explicitly enable the package and provide an absolute Python interpreter and trusted workspace roots. It does not mount, install, or call another GIS plugin.

## Runtime and backend

The supported development deployment is Linux x86_64 with Python 3 and GDAL 3.11.5 bindings (`osgeo.gdal`, `osgeo.ogr`, and `osgeo.osr`) plus NumPy. The interpreter and native libraries are host-provisioned; this package does not redistribute GDAL, PROJ, Python, GEOS, or system libraries. The adapter uses GDAL raster reclassify for fixed interval mapping and GDAL Polygonize/Rasterize for equal-value 4/8-connected labels. Backend names and the actual GDAL release are returned in every successful receipt. No backend substitution is performed.

GDAL's upstream license and the licenses of its drivers and transitive native dependencies must be reviewed for the target installation. The package's own JavaScript and Python adapter are MIT licensed. A successful local run is not a redistribution or complete dependency-license approval. Windows, non-GTiff drivers, rotated grids, warped grids, and remote filesystems are unverified or unsupported.

## Files, isolation, and network

Inputs and outputs are workspace-relative local `.tif`/`.tiff` files. Absolute paths, URI syntax, dot components, symlink and hard-link aliases, external sidecars, source/output aliasing, and replacing an existing output are rejected. The input is opened read-only through no-follow directory descriptors and is hashed before and after processing. Publication is atomic and no-replace; temporary files are private to the call and are removed on normal failure.

The worker runs with a fixed argv, no shell command construction, disabled GDAL driver discovery/PAM writes, PROJ network disabled, and a network-syscall denial via libseccomp in the worker process. Cancellation and timeout are propagated to the child; callers must inspect the termination state before retrying if the process exit is unknown. The host must not expose the worker's private temporary directory to untrusted writers. This is process-level syscall filtering, not an OS sandbox; network filesystems and hostile same-UID descriptor access are outside its guarantees.

## Budgets and semantics

The [host limits](README.md#use-this-package) apply alongside a 512 MiB to 2 GiB address space and a timeout of at most 180 seconds. The input snapshot requires a temporary budget of twice the encoded input plus 1 MiB. The worker also checks available disk space. These limits apply together, so an input at the file ceiling can exceed the snapshot budget.

Interval admission reserves 128 MiB for the runtime, 16 MiB for the GDAL cache, the decode block and 64 bytes per cell in a working window within half the address space. The disk estimate adds the input snapshot, a Float64 raster, three Byte or UInt16 rasters (mapped, classified and staged), and 1 MiB for metadata. The worker checks actual sizes before publication. Region admission retains separate per-cell estimates for in-memory polygons and temporary rasters.

Values outside the explicit interval domain, source NoData, invalid masks, and nonfinite values become output NoData `0`; valid counts and each exclusion count are reported. Interval boundaries are `[left,right)` except for the final interval, which is closed on the right. Class codes are unique positive Byte/UInt16 values.

Region mode labels equal-valued valid cells using GDAL's 4- or 8-connectivity and does not merge small regions. Region IDs are execution-local labels without land-cover or scientific meaning. Scale/offset metadata, missing CRS, rotated transforms, unknown grid metadata, and unsupported masks fail closed. Output is read back before publication and the receipt records grid, CRS, hashes, counts, component information, backend version, and `EXPLORATORY_ONLY` limitations.

This package does not implement Jenks/natural-break selection, arbitrary expressions or reclassification rules, semantic region merging, warping, scientific validation, or land-cover interpretation. Threshold selection and scientific suitability remain the caller's responsibility.
