# GIS Hydro Flood

`hydro.flood_scenario` runs the pinned GRASS GIS `r.lake` static connected water-level scenario on a workspace-relative metre DEM. It starts from one exact pixel-centre seed, uses eight-neighbour connectivity, preserves the DEM valid mask and publishes a wet mask, relative terrain depth, manifest and QC report.

The scenario describes terrain connectivity below a declared static water level. It carries explicit limits for the DEM vertical datum, boundary truncation, NoData barriers and quantization. It does not model runoff, flow routing, velocity, duration, peak discharge, flood probability or hydrodynamics.

Native tool failures expose the original refusal code on DSH tool results. The GIS workbench retry policy uses that code to guide input correction or stop dependent work for review.
