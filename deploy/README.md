# GIS runtime deployment

The Conda specifications and Pixi feature profiles declare local CPU environments for GIS workbench deployment. Conda and Pixi solvers must resolve these input specifications on the target platform. A separate lock is required before redistributing a resolved environment.

The OCI layers use a local Fedora 43 image and a build context containing an approved RPM dependency closure, a compatible Node executable and the pinned DSH runtime. Supply the local image with `--build-arg CORE_BASE=...` if it carries a different local tag. The core layer expects Python, GDAL Python bindings, PROJ data, Bubblewrap, GNU runtime tools, QGIS and GRASS. RS and 3D CPU layers add their local Python numerical dependencies. Mount an installed Profile home under `/dsh-home` and the authorized workspace at `/workspace`. Use `--network=none` for offline builds and smoke tests.

Read execution coverage from the M4 report for the tested runtime. It records exact installed software and Profile results. OCI image contents require independent verification when the offline RPM closure and image are available.

The R01 SBOM generator records package metadata and checksums under `software`, separate algorithm and engine licenses under `engines`, and terms for samples under `publicSampleDatasets`. A null software license requires inspection of that package's license files. Check the exact dataset item before redistribution. The sample entries are references.

The Fedora 43 host checks cover CPython 3.14.5, Python GDAL bindings 3.11.5, PROJ and its database 9.6.2, QGIS 3.44.12, GRASS 8.4.1 and Bubblewrap 0.11.0. The OCI build requires the corresponding offline RPM set for its layers. The workbench release verifier records runtime and image checks independently.
