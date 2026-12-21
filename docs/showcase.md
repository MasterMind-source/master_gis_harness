# Live Workbench Showcase Across All 11 Domains

English | [中文](showcase.zh.md)

Back to [Master GIS Harness README](../README.md). This gallery documents real end-to-end sessions spanning every local domain pack in Master GIS Harness: the shared foundation, all 7 balanced core domains, all 3 specialist extensions, and the cross-platform desktop launcher on Linux and Windows 10. All workbench sessions ran against real local spatial datasets using `deepseek-flash` in an offline browser view (`1920 × 1080`, zero external browser requests). Every reported number comes from tool outputs and independent physical readback; preview badges marked `UNKNOWN` indicate assets without a bound scientific receipt.

## GIS manuals

- [GIS quick start, onboarding and creation mode](gis/operations.md)
- [Urban vector analysis, spatial statistics and cross-run comparison](gis/vector-analytics.md) · [Feature selection demo](gis/vector-analytics.md#use-the-workbench-and-check-results)
- [Terrain, hydrology, thematic cartography and QGIS Studio](gis/qgis-studio.md) · [QGIS preview and visual QA demo](gis/qgis-studio.md#use-the-workbench-and-check-results)
- [Scientific data, batch aggregation and research reproducibility](gis/workflows.md) · [Batch run comparison demo](gis/workflows.md#use-the-workbench-and-confirm-the-run)
- [Multi-source remote sensing and GeoAI modeling and evaluation](gis/geoai.md)
- [3D point clouds and geodetic surveying](gis/3d-survey.md) · [3D terrain picking example](gis/3d-survey.md#use-the-workbench-and-confirm-the-selection)

## Workbench examples

| Domain | Balanced pack(s) | Representative task & verified result | Screenshots |
|---|---|---|---:|
| [01 · Vector governance & spatial join](#domain-01) | `gis-pack-foundation`, `gis-pack-vector-data` | 19 of 230 Lower Manhattan subway entrances intersect flood polygons (19 pairs) + byte-verified mixed ZIP | 1 |
| [02 · Thematic mapping & click-back restyling](#domain-02) | `gis-pack-cartography-pro` | Initial A4 200 dpi elevation map → click FID 3 → restyle 12,195 cells (24.30%) in magenta | 2 |
| [03 · Raster, terrain & static flood screening](#domain-03) | `gis-pack-terrain-hydro` | USGS 3DEP 90 m vs 95 m static water level adds 62.18 ha of connected inundation | 1 |
| [04 · Spatial statistics & IDW cross-validation](#domain-04) | `gis-pack-spatial-analytics` | 4-fold spatial block cross-validation covers 92/121 samples (RMSE 8.15 m, MAE 7.01 m) | 2 |
| [05 · Remote sensing & lazy tool activation](#domain-05) | `gis-pack-remote-sensing` | On-demand activation of vegetation tool identifies 41,956 / 65,534 valid Landsat 8 pixels (NDVI ≥ 0.5) | 1 |
| [06 · 3D surfaces & sandboxed WebGL2 picking](#domain-06) | `gis-pack-3d-pointcloud` | 50,176-vertex / 99,458-triangle terrain GLB with offline `connect-src 'none'` coordinate picking | 2 |
| [07 · Geodesy, GNSS & network adjustment](#domain-07) | `gis-pack-geodesy-survey` | GNU Gama 2.33 fixed-datum adjustment (8 stations, 15 observations, +1.4 mm loop closure) | 2 |
| [08 · Open-source desktop engines](#domain-08) | `gis-pack-ext-engines` | GRASS GIS 8.4.1 `r.neighbors` 3×3 median filter narrows elevation range by 1.026 m (50,176 exact cell matches) | 2 |
| [09 · Photogrammetry & orthomosaic QC](#domain-09) | `gis-pack-photogrammetry` | Boulder NAIP 1 m mosaic achieves 92.35% valid coverage (163,840 / 177,408 pixels) with 0 interior voids | 2 |
| [10 · Free GeoAI Lab & RTX 4060 monitoring](#domain-10) | `gis-pack-geoai-dev` | 40-epoch YOLO11n run with 4 bounded AI reviews, 1.07 × 10⁻⁹ px back-projection precision, and honest cross-region limit (`mAP@0.50 = 0.0138`) | 2 |
| [11 · Cross-platform launcher & Windows 10](#domain-11) | Desktop & CLI Launcher + OCI | Native Linux & Windows 10 Tauri v2 launchers + Windows 10 OCI 50 m flood buffer overlay (43/230 entrances, 56 pairs) | 5 |

<a id="domain-01"></a>

## 01 · Vector governance & spatial join

**Packs:** `gis-pack-foundation`, `gis-pack-vector-data` · **Verified result:** 19 of 230 entrances hit across 39 Lower Manhattan flood polygons (19 intersecting pairs). The delivery card verifies the 110,592-byte output GeoPackage and 111,703-byte ZIP archive with byte-identical unpacked contents.

**Prompt:** Clean leading/trailing whitespace on station names in `entrances.gpkg` (keeping `source_fid`, `stop_name`, and `borough`), run an unbuffered intersection count against `flood.gpkg`, write `outputs/joined.gpkg`, package `delivery.zip`, and summarize total entrances, hits, pairs, and scope directly from the spatial-join receipt.

**Tool chain:** `skill` × 3 → `workspace.discover` × 2 → `gis_metadata_index.query` × 2 → `dataset.schema_validate` × 2 → `dataset.attributes.clean` → `spatial.relate` → `gis.delivery.export` (path retry) → `gis.provenance.query` × 2 → `gis.delivery.export`

**Scope & limits:** Local GeoPackage workflow (PostGIS not used in this session). Unbuffered raw point screening using NYC DOT / NYC Open Data and FEMA preliminary flood zones; see [Domain 11](#domain-11) for the 50 m buffered comparison.

![Vector spatial join dialogue, map overlay, and linked attribute table](assets/showcase/01-vector-join.png)

<a id="domain-02"></a>

## 02 · Thematic mapping & click-back restyling

**Packs:** `gis-pack-foundation`, `gis-pack-cartography-pro` · **Verified result:** Turn 1 produces a standard A4 landscape 200 dpi elevation map for Raleigh (USGS 3DEP). Selecting representative point FID 3 in the right pane mints a single-use selection nonce and sends it back to the agent, which highlights the 90–100 m band (12,195 cells, 24.30%) in magenta while preserving the initial map.

**Prompt (2 turns):** First generate a Chinese hypsometric elevation map of `raleigh.tif` using `style.json` (A4 landscape, 200 dpi, USGS 3DEP attribution) saved to `outputs/map.png`. Then click a band in `bands.gpkg`, attach the selection back to the chat, highlight that band in magenta, update the title, and save `outputs/focus.png` without overwriting the first version.

**Tool chain:** `skill` × 3 → `workspace.discover` × 3 → `gis_metadata_index.query` × 2 → `gis_discover_capabilities` → `map.compliance_check` (initial fail & fix) → `gis_discover_capabilities` × 2 → `workspace.reference` × 3 → `map.produce` → `map.compliance_check` → `map.produce`

**Scope & limits:** Demonstrates single-map compliance check recovery and click-back incremental restyling; multi-sheet atlas and offline HTML export are part of the same pack.

![Initial A4 landscape elevation map before click-back selection](assets/showcase/18-map-initial.png)

![Restyled elevation map with the clicked 90–100 m band highlighted in magenta](assets/showcase/02-map-selection.png)

<a id="domain-03"></a>

## 03 · Raster, terrain & static flood screening

**Packs:** `gis-pack-foundation`, `gis-pack-terrain-hydro` · **Verified result:** Raising the static water level from 90 m to 95 m expands connected inundation from 223.05 ha to 285.23 ha (+62.18 ha), while maximum depth rises from 18.25 m to 23.25 m and all 90 m wet cells remain wet at 95 m.

**Prompt:** Run 8-connected static bathtub flood screening on `inputs/raleigh.tif` from the low-point seed `(169585, 3963205)` in `EPSG:26918` for 90 m and 95 m water levels, store outputs under `flood90` and `flood95`, and compare wet cell counts, areas, max depths, and boundary limitations.

**Tool chain:** `skill` × 5 → `raster.inspect` → `workspace.discover` → `gis_metadata_index.query` → `raster.band_statistics` → `hydro.flood_scenario` × 2 → `raster.inspect` × 4 → `raster.band_statistics` × 4

**Scope & limits:** Both wet extents touch the DEM boundary and the named vertical datum is unconfirmed; static bathtub screening does not model dynamic flood hydraulics.

![Bi-level flood depth Swipe divider and raster histogram in the workbench](assets/showcase/03-flood-swipe.png)

<a id="domain-04"></a>

## 04 · Spatial statistics & IDW cross-validation

**Packs:** `gis-pack-foundation`, `gis-pack-spatial-analytics` · **Verified result:** Inverse distance weighting (IDW, power 2, 4 km radius, 3–128 neighbors, convex hull mask) fills 40,401 of 50,176 10 m grid cells. Four-fold 560 m spatial block cross-validation (seed 52) predicts 92 of 121 held-out samples with **RMSE = 8.15 m** and **MAE = 7.01 m** (29 held-out samples outside local hull/neighbor support).

**Prompt:** Interpolate the `elev` field from `inputs/samples.gpkg` (`EPSG:26918`, 10 m grid, power 2, 4 km search radius, 3–128 neighbors inside the convex hull), run 4-fold spatial block cross-validation with 560 m blocks and seed 52, save to `outputs/idw`, and report coverage, RMSE, MAE, and accuracy limitations.

**Tool chain:** `skill` × 4 → `workspace.discover` → `gis_metadata_index.query` → `workspace.discover` → `gis_metadata_index.query` → `gis_ext_gdal_ogr.run` → `spatial.interpolate` → `raster.inspect` → `workspace.discover` → `gis.provenance.query` × 3 → `raster.band_statistics` → `skill`

**Scope & limits:** Uses DEM pixel-center samples for spatial block validation without independent field survey checkpoints.

![Spatial interpolation dialogue and interpolated elevation raster preview](assets/showcase/10-spatial-stats-idw.png)

![Detailed view of the interpolated IDW grid and cross-validation metrics](assets/showcase/11-spatial-stats-idw-detail.png)

<a id="domain-05"></a>

## 05 · Remote sensing & lazy tool activation

**Packs:** `gis-pack-foundation`, `gis-pack-remote-sensing` · **Verified result:** Dynamically activates the deferred vegetation theme tool via `gis_set_active_tools` (`STAGED` → tool addition) and classifies **41,956 of 65,534 valid Landsat 8 pixels** (64.02%) with NDVI ≥ 0.5 as vegetation candidates in the Oakland Hills scene.

**Prompt:** Activate the vegetation thematic tool on demand, evaluate the NDVI and quality layers declared in `assets/east-bay.json` at exploratory threshold 0.5, output the vegetation mask under `runs/green`, list the activated tool, report valid/hit/unevaluated pixel counts and ratio, and state whether this confirms forest cover.

**Tool chain:** `skill` × 2 → `workspace.discover` → `gis_discover_capabilities` → `workspace.discover` × 2 → `gis_discover_capabilities` → `gis_metadata_index.query` → `gis_set_active_tools` (`STAGED`) → `gis_ext_gdal_ogr.run` × 2 → `gis_set_active_tools` (`STAGED`) → `raster.forest_mask` → `gis_ext_gdal_ogr.run` → `workspace.discover` → `gis.provenance.query`

**Scope & limits:** A single-date NDVI threshold identifies high-greenness vegetation candidates only and cannot classify forest cover without structural or multi-temporal evidence.

![Two-level lazy tool activation dialogue and vegetation mask comparison](assets/showcase/04-vegetation-mask.png)

<a id="domain-06"></a>

## 06 · 3D surfaces & sandboxed WebGL2 picking

**Packs:** `gis-pack-foundation`, `gis-pack-3d-pointcloud` · **Verified result:** Converts the approved USGS 3DEP DEM into a terrain GLB mesh (**50,176 vertices, 99,458 triangles**) matching its recorded SHA-256 digest and launches an offline WebGL2 viewer (`sandbox="allow-scripts"`, `connect-src 'none'`) with challenge-verified surface coordinate picking before and after camera rotation.

**Prompt:** Convert the approved Raleigh 3DEP elevation grid into a terrain mesh under `terrain/`, prepare an offline WebGL2 viewer under `runs/viewer` bound to the generated GLB and its digest, and summarize source, stride, vertex count, triangle count, viewer path, and elevation reference limits.

**Tool chain:** `skill` × 3 → `workspace.discover` × 2 → `gis_metadata_index.query` → `gis_discover_capabilities` → `workspace.discover` → `workspace.reference` → `gis_discover_capabilities` → `workspace.discover` → `gis.provenance.query` → `workspace.resolve` → `three_d.convert_surface` → `three_d.web.prepare_viewer`

**Scope & limits:** Rendered on a DEM surface mesh under software WebGL (SwiftShader) in headless verification; does not measure physical GPU frame rate or raw point-cloud throughput.

![Full 3D terrain conversion dialogue alongside the offline WebGL2 workbench](assets/showcase/19-terrain-webgl2-dialogue.png)

![Sandboxed WebGL2 terrain mesh viewer with coordinate picking readout](assets/showcase/05-terrain-webgl2.png)

<a id="domain-07"></a>

## 07 · Geodesy, GNSS & network adjustment

**Packs:** `gis-pack-foundation`, `gis-pack-geodesy-survey` · **Verified result:** GNU Gama 2.33 performs fixed-datum adjustment on the public Stroner A 1D leveling network (8 stations, 15 observations, 8 degrees of freedom), reporting a signed loop closure of **+1.4 mm** on `51→11→38→51`. Independent weighted least-squares cross-check confirms a standard deviation ratio of 0.684, passing the 95% global test with maximum absolute residual 3.84 mm.

**Prompt:** Run GNU Gama fixed-datum adjustment on `assets/stroner-levelling-a.gkf` into `runs/leveling`, compute the signed loop closure for `51→11→38→51` from observations `15.4974 m`, `18.4828 m`, and `33.9788 m`, summarize points, observations, degrees of freedom, and global test status, and note whether this establishes field survey accuracy.

**Tool chain:** `workspace.discover` → `skill` × 2 → `survey.adjust_network` → `workspace.discover`

**Scope & limits:** Public 1D leveling benchmark (`stroner-levelling-a.gkf`); right pane plots adjusted station elevations and leg residuals from `adjustment.json`. Does not validate GNSS positioning or certify field accuracy.

![GNU Gama leveling network adjustment dialogue with elevation and residual chart](assets/showcase/12-geodesy-gama-adjustment.png)

![Station elevation and leg residual diagnostic chart from GNU Gama adjustment](assets/showcase/13-geodesy-gama-detail.png)

<a id="domain-08"></a>

## 08 · Open-source desktop engines

**Packs:** `gis-pack-foundation`, `gis-pack-ext-engines` · **Verified result:** GRASS GIS 8.4.1 runs a 3×3 neighborhood median filter (`r.neighbors`) on the 224 × 224 Raleigh USGS 3DEP grid (`EPSG:26918`), modifying 28,504 cells and narrowing the elevation range by **1.026 m** (mean shifts from 92.8017 to 92.8066). Independent 3×3 median recomputation matches all **50,176 output pixels exactly**.

**Prompt:** Use GRASS GIS to apply a 3×3 neighborhood median filter on `inputs/raleigh.tif` into `median`, compute band-1 statistics for both input and output under `outputs/`, compare valid counts, min, max, and mean, and note the limitations of neighborhood filtering.

**Tool chain:** `skill` × 3 → `gis_discover_capabilities` → `workspace.discover` → `gis_metadata_index.query` → `workspace.discover` × 3 → `raster.band_statistics` → `gis_ext_grass_gis.run` → `raster.band_statistics` → `gis.provenance.query` → `workspace.discover` × 2

**Scope & limits:** Engine metadata leaves elevation unit as `UNKNOWN` and vertical datum unverified; median filtering smooths local micro-relief and ridges.

![GRASS GIS median filter dialogue and side-by-side terrain raster comparison](assets/showcase/14-oss-engines-grass-median.png)

![Detail view comparing the GRASS filtered raster against the source DEM](assets/showcase/15-oss-engines-grass-detail.png)

<a id="domain-09"></a>

## 09 · Photogrammetry & orthomosaic QC

**Packs:** `gis-pack-foundation`, `gis-pack-photogrammetry` · **Verified result:** Mosaics two georeferenced Boulder NAIP orthophotos onto a 1 m `EPSG:26913` grid with **163,840 / 177,408 valid pixels (92.35% coverage)**, 20,480 overlapping pixels, 13,568 exterior blank pixels, and **0 interior coverage voids**. Independent last-image-wins reconstruction matches all 4 RGBA bands byte-for-byte.

**Prompt:** Mosaic the authorized `boulder-naip` orthophotos into `boulder`, inspect whether interior holes exist, report pixel size, grid dimensions, valid coverage percentage, and interior vs. exterior blank pixel counts, and explain whether these metrics validate aerial triangulation accuracy.

**Tool chain:** `skill` × 4 → `workspace.discover` → `gis_discover_capabilities` → `workspace.discover` × 2 → `gis_metadata_index.query` × 2 → `gis.provenance.query` → `gis_metadata_index.query` × 2 → `workspace.discover` × 2 → `photo.ortho_process` → `workspace.discover` → `gis.provenance.query` × 2 → `gis_metadata_index.query`

**Scope & limits:** Inputs are pre-orthorectified NAIP imagery; coverage completeness checks mosaic continuity and does not measure SfM/ODM camera-pose or geolocation accuracy.

![Boulder NAIP orthomosaic QC dialogue and RGB mosaic workbench preview](assets/showcase/16-photogrammetry-ortho-qc.png)

![High-resolution RGB detail of the mosaicked Boulder NAIP orthophoto](assets/showcase/17-photogrammetry-ortho-detail.png)

<a id="domain-10"></a>

## 10 · Free GeoAI Lab & RTX 4060 monitoring

**Packs:** `gis-pack-foundation`, `gis-pack-geoai-dev` · **Verified result:** An audited YOLO11n training run on an RTX 4060 Laptop (8 GB VRAM, soft memory guardrails) ran 40 epochs with 4 bounded read-only AI consultations (best tile validation at epoch 21). Geographic back-projection across 292 source points matches the GDAL inverse within **1.07 × 10⁻⁹ px** (1.54 × 10⁻¹⁰ px under rotated affine + asymmetric padding).

**Honest cross-region scientific limit:** Trained on a single urban Tangshan scene and validated on Cairo (`mAP@0.50 = 0.5622` at confidence 0.35), zero-shot transfer to the held-out wooded suburban Rigaud scene dropped to **`mAP@0.50 = 0.0138`** (4 of 122 buildings matched, 16 false positives, 118 misses; P95 center error 16.09 px across the 4 matches). Independent CPU ONNX evaluation accurately caught the failure and blocked operational delivery. Imagery and annotations come from [Geoalert Satellite Buildings Benchmark](https://huggingface.co/datasets/Geoalert/Geoalert_satellite_buildings) (2026, Apache-2.0).

![RTX 4060 training loss, tile validation curves, and four bounded AI monitor reviews](assets/showcase/06-training-monitor.png)

![Geographic back-projection overlay comparing dashed yellow detections with cyan reference footprints on four Rigaud regions](assets/showcase/07-building-footprints.png)

<a id="domain-11"></a>

## 11 · Cross-platform launcher & Windows 10

**Packs:** Desktop & CLI Launcher (`apps/gis-launcher-desktop/`, `packages/gis/launcher-core/`) + Linux `L1_BWRAP` / `L1_OCI` & Windows 10 `L1_OCI` · **Verified result:** Both Linux and Windows 10 native Tauri v2 desktop shells manage isolated instances, verify Ed25519-signed domain packs, run `gis-doctor`, and share host-only WAL usage accounting. On Windows 10 in `L1_OCI` mode, an end-to-end 50 m buffered flood overlay matched **43 of 230 entrances across 56 intersecting pairs**, producing a 498,398-byte GeoPackage and 501,016-byte mixed ZIP verified by physical readback.

**Windows 10 E2E prompt:** Serially execute `vector.buffer` (50 m around `entrances.gpkg`), `spatial.relate` (intersects `flood.gpkg`), `map.produce` (v1 layout overlaying buffers on rasterized flood polygons), and `gis.delivery.export` (`bundle-mixed-v1` → `mixed.zip`), then summarize entrance count, hits, pairs, and sample-only scope.

**Tool chain:** `skill` × 4 → `vector.buffer` → `spatial.relate` → `map.produce` → `gis.delivery.export`

**Scope & limits:** The Windows 10 example uses the native desktop launcher and Windows Credential Manager. The workbench uses a configured Linux OCI environment. Confirm container and engine readiness for your deployment.

![Linux desktop launcher showing host diagnostics, instances, and shared usage](assets/showcase/08-launcher.png)

![Linux desktop launcher balanced domain pack selection](assets/showcase/20-launcher-packs.png)

![Native Windows 10 Tauri v2 desktop launcher main view](assets/showcase/21-win10-launcher-main.png)

![Native Windows 10 Tauri v2 desktop launcher pack composition view](assets/showcase/22-win10-launcher-packs.png)

![Windows 10 OCI workbench showing 50 m buffered entrances, flood polygons, and linked attributes](assets/showcase/09-windows-workbench.png)
