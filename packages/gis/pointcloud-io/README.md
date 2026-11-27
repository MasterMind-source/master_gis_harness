# GIS point-cloud IO

`@deepseek-ai/dsh-gis-pointcloud-io` owns the stable `pointcloud.io` Tool for bounded LAS/LAZ inspection, conversion, rectangular clipping and fixed grid tiling. It uses a small allowlist of PDAL readers, `filters.crop`, `filters.splitter`, and LAS/LAZ writers.

The Tool accepts only workspace-relative nonsymlink paths and publishes a new output directory after PDAL read-back checks. It does not accept arbitrary PDAL pipelines, shell arguments, URLs, reprojection, classification, denoising, filtering, or surface generation. COPC is deliberately disabled until a separate build and metadata fidelity audit is complete.

The receipt records source/output hashes, point counts, bounds, CRS, backend identity and limitations. A PASS is an engineering/file invariant result; scientific accuracy, registration and classification remain UNVERIFIED. The package expects a host-provided Python interpreter and `/usr/bin/pdal`; exact build and license closure must be pinned by the host profile.
