---
description: "Derive terrain layers and viewsheds, refine Chinese watershed maps in QGIS Studio, and run catalog or custom Processing recipes."
---

# Terrain, Hydrology, Cartography and QGIS Studio

English | [中文](qgis-studio.zh.md)

<a id="what-problems-it-solves"></a>

<a id="qgis-studio-and-professional-cartography"></a>

<a id="qgis-studio-与专业制图"></a>

This manual covers **Pillar 2 (Terrain & Cartography)** and **Pillar 5 (QGIS Studio & Open-Source Ecosystem)**: DEM derivatives, viewsheds, watershed analysis, Mode B map layouts and GeoPDF atlases, QGIS Processing recipes, custom signed scripts/models, and optional Mode A desktop streaming.

**Contents**

- [Prerequisites and integrated packs](#prepare-data-and-activate-capabilities)
- [Terrain derivatives, viewshed, and hydrology](#ask-the-ai-directly)
- [Map layouts and GeoPDF atlases](#produce-and-check-maps)
- [QGIS Processing and custom scripts](#run-qgis-processing-recipes)
- [Output verification](#use-the-workbench-and-check-results)
- [Troubleshooting](#recover-from-common-errors)
- [Runtime boundaries and Mode A desktop](#verify-deliverables-and-scientific-limits)

<a id="prepare-data-and-activate-capabilities"></a>

## Prerequisites and integrated packs

Use a writable workspace, a trusted `.qgs` or `.qgz` project with readable local layers, and a rendering font with required Chinese glyphs (such as Noto Sans CJK SC). [Workbench setup](operations.md#choose-and-verify-packs)

| Task | Signed integrated pack | Data and environment |
| --- | --- | --- |
| Minjiang terrain, viewshed, hydrology & atlas | `gis-pack-scenario-watershed-map.dspack` (references `gis-pack-terrain-hydro` & `gis-pack-cartography-pro`); add `gis-pack-qgis.dspack` for QGIS backend | Copernicus GLO-30 DEM clipped to `EPSG:32648` (north-up square metre pixels, declared NoData, EGM2008 datum), aligned OSM main stem/towns, sub-basins, lightweight layout DEM, and two named atlas coverage features. |
| Lower Manhattan parcel Processing | `gis-pack-qgis.dspack`; add `gis-pack-scenario-parcel-map.dspack` for cartography | NYC Open Data parcels (and building footprints for count maps) in `EPSG:26918`. |
| Reviewed custom QGIS scripts & models | `gis-pack-qgis.dspack` + separately authorized `gis-pack-geoai-dev.dspack` | Prepared Minjiang sub-basins and reviewed signed QGIS script/model snapshots in an isolated worker. |

<a id="ask-the-ai-directly"></a>

## Terrain derivatives, viewshed, and hydrology

### Slope, aspect, hillshade, and watersheds

1. Open the Minjiang project and verify DEM, river, and settlement alignment alongside elevation units, vertical datum, NoData mask, outlet position, and extent.
2. Derive slope, aspect, and hillshade as separate rasters while retaining the source DEM.
3. Route flow on the projected DEM to delineate watersheds and check basin/outlet placement against rivers and terrain. [Hydrology recipes](../../packages/gis/ext-qgis-processing/README.md#interaction-details)

> Use the clipped Minjiang DEM to calculate slope, aspect, and hillshade. Save each result separately.

**Expected result.** All three derivative rasters open independently and align with the source DEM. In the separate 735 m water-level screening example, 14,390 wet cells reach the DEM edge. [Screening limits](#verify-deliverables-and-scientific-limits)

### Terrain viewshed

1. Prepare a projected metre DEM with declared CRS and NoData and install `gis-pack-terrain-hydro.dspack`.
2. Specify observer coordinates in the DEM CRS, height above ground, and an explicit maximum distance (`max_distance_m`).
3. Reopen the GeoTIFF in GDAL or QGIS to verify dimensions, CRS, and visible vs. non-visible cell counts.

> Use `data/dem-utm48n.tif` to create a viewshed map near Dujiangyan at easting 367,700 m, northing 3,430,040 m, observer height 2 m, maximum distance 5,000 m. Save as `sichuan-viewshed.tif` and report the pixel counts.

**Expected result.** The 5,000 m Dujiangyan viewshed produces a 335 × 335 `EPSG:32648` raster (6,779 visible, 105,446 non-visible, 0 NoData), matching independent GDAL readback pixel for pixel under a straight-line model without curvature or refraction correction.

![Dujiangyan 5,000 m viewshed pixel counts and model notes](../assets/manual/sichuan-viewshed.png)

<a id="produce-and-check-maps"></a>

<a id="生产与检查地图"></a>

## Map layouts and GeoPDF atlases

<a id="edit-a-project-in-mode-b"></a>

<a id="在-mode-b-编辑项目"></a>

### Mode B preview and draft rendering

1. Open the Minjiang project in Mode B, enable multi-layer print layout and atlas tools, and set the landscape extent to the lightweight DEM.
2. Stack sub-basins, Minjiang main stem, and towns over elevation; set title `岷江走廊` with legend and scale bar.
3. Render and inspect the PNG draft before requesting revisions.

> Render a landscape map titled 岷江走廊 using the prepared terrain, sub-basins, river, and towns. Save a PNG with a legend and scale bar.

**Expected result.** The PNG covers the full terrain extent with all requested layers and cartographic elements.

![Minjiang project preview, terrain layers, and georeferenced map outputs](../assets/showcase/watershed-map-review.webp)

### Visual review and GeoPDF atlas export

1. Attach the draft PNG; hide opaque sub-basin fills and order layers top-to-bottom as towns, main stem, elevation.
2. Attach the revision; update title to `四川岷江走廊地形与水系图`, place the legend on the right, and align `汶川、映秀、都江堰` in one line beneath the legend clear of the map frame.
3. Attach the final PNG to check glyph coverage and overlaps, then configure the Wenchuan and Dujiangyan coverage pages with index extent 325,000–425,000 m E, 3,370,000–3,530,000 m N.
4. Export separate GeoPDF pages and verify page names, main/index maps, CRS, and extents independently. [Atlas export](../../packages/gis/map-atlas/README.md#usage)

> Check the attached revision for overlapping labels or missing Chinese characters. Export one GeoPDF per atlas area using the configured index extent.

**Expected result.** Three visual reviews verify draft, revision, and final layout; export yields separate georeferenced GeoPDF pages for Wenchuan and Dujiangyan.

![Revised Minjiang map and links to the two GeoPDF pages](../assets/manual/watershed-map-review.png)

<a id="run-qgis-processing-recipes"></a>

<a id="运行-qgis-processing-配方"></a>

## QGIS Processing and custom scripts

### Catalog Processing recipes

1. Verify PyQGIS/GDAL, the approved `qgis_process` binary, and the recipe catalog so recipe digests match approvals. [Processing setup](../../packages/gis/ext-qgis-processing/README.md#interaction-details)
2. Run parcel centroids and convex hulls into separate GeoPackages.

> Run QGIS centroids on the New York parcel layer and save the points to a separate GeoPackage. Report the output path.

**Expected result.** Centroids produce 799 points and convex hulls produce 799 polygons.

![Lower Manhattan map shaded by parcel building count](../assets/showcase/parcel-map.png)

### Reviewed custom scripts and models

1. Pin active signed script and `.model3` snapshots in the configured offline environment and review all four workflow approval digests before running. [Workflow approval](operations.md#use-the-workbench-and-review-approvals)
2. Run the 100 m buffer script and center-point model on the original sub-basins into separate GeoPackages and verify geometry counts independently.

> Run the approved 100 m buffer script and center-point model on the original Minjiang sub-basins. Save the two outputs separately and report their feature counts.

**Expected result.** The script outputs 64 valid buffer polygons and the model outputs 64 points.

![Approved QGIS script and model outputs for the Minjiang sub-basins](../assets/manual/qgis-custom-processing.png)

<a id="use-the-workbench-and-check-results"></a>

## Output verification

1. Check result cards for project, layer name, geometry type, CRS, units, and output paths; attach selections before querying specific features.
2. Reopen rasters, vectors, and individual GeoPDF pages in an independent GIS reader to verify geometry, CRS, and extents.
3. If a combined multi-page GeoPDF is needed, assemble and verify it on the host from the independently checked pages.

**Expected result.** Independent readers open every output with intact geometry, CRS, and georeferencing.

<a id="recover-from-common-errors"></a>

## Troubleshooting

| Symptom / Code | Cause | Resolution |
| --- | --- | --- |
| Terrain obscured in draft | Opaque sub-basin fill. | Hide fill, keep towns and river above DEM, and rerender. |
| Missing Chinese glyphs or overlapping labels | Missing font glyphs or crowded layout. | Install CJK font in rendering runtime, adjust layout, and re-review PNG. |
| Extent clip fails / `BACKEND_ERROR` | `gdal:cliprasterbyextent` requires `qgis_process` and optional `gdal_translate` visible on the native worker's `/usr/bin:/bin` PATH (not only the host shell PATH). | Run `gis-doctor` or Launcher environment check to compare host vs. worker PATH and install the missing command. |
| `EXTENSION_NOT_ACTIVE` | Extension snapshot is disabled. | Check status and select an active approved snapshot. [Extension management](operations.md#approve-and-activate-extensions) |
| `EXTENSION_REVOKED` | Signed snapshot was revoked under lock. | Stop using that snapshot and approve a replacement. |
| Desktop launch fails / `MODE_A_FAILED` | Missing `xpra` helper or incompatible layer paths. | Abort handover, verify [Mode A requirements](#stream-the-optional-mode-a-desktop), and continue in Mode B. |

<a id="verify-deliverables-and-scientific-limits"></a>

## Runtime boundaries and Mode A desktop

- **Flood screening.** The 735 m screening result stops at the DEM boundary; conditions outside the grid remain unresolved.
- **Atlas assembly.** Export produces independently georeferenced single-page GeoPDFs; combined multi-page files are assembled and checked on the host.

<a id="stream-the-optional-mode-a-desktop"></a>

<a id="使用可选的-mode-a-桌面串流"></a>

### Optional Mode A desktop streaming

Mode B runs headless PyQGIS preview and Processing. Interactive Mode A streaming additionally requires host QGIS, Xvfb, Xpra with HTML5 assets, and a compatible viewer. Save or discard pending edits before handover, and commit reviewed desktop changes before resuming Mode B. [Desktop handover](../../packages/gis/qgis-studio/README.md#desktop-handover) · [Back to overview](../../README.md)
