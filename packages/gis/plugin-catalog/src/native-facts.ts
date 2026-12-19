/** Measurements from successful native tool results, independent of delivery permissions. */
import { createHash } from 'node:crypto'
import { gisCapability } from './capabilities.ts'
import type { VerifiedFact } from './facts.ts'

type Fields = Record<string, unknown>
type Measurement = [string, string, string, string]
const feature: Measurement = ['featureCount', 'output.count', 'features', 'Published features']
const covered: Measurement = ['coveredPixelCenters', 'qc.coveredPixelCenters', 'cells', 'Covered pixel centers']
const reference: Measurement = ['fileBytes', 'ref.bytes', 'bytes', 'Referenced file length']
const samples: Measurement = ['samples', 'n', 'rows', 'Sample count']
const analytical: Record<string, Measurement[]> = {
  'spatial.interpolate': [['validCells', 'validCells', 'cells', 'Predicted cells'], ['coverage', 'coverage', '1', 'Holdout coverage']],
  'spatial.weights.inspect': [['observations', 'observations', 'features', 'Eligible polygons'],
    ['directedEdges', 'directed_edges', 'edges', 'Directed adjacency count']],
  'spatial.pattern.analyze': [['observations', 'weights.observations', 'features', 'Eligible polygons'],
    ['moranI', 'analysis.I', '1', 'Global Moran’s I'], ['pValue', 'analysis.p_value', '1', 'Two-sided permutation p-value']],
  'spatial.regression.prepare_from_samples': [samples],
  'spatial.regression.fit': [samples, ['rSquared', 'ols_r2', '1', 'In-sample coefficient of determination']],
  'spatial.regression.validate': [samples, ['rmse', 'RMSE', 'unit', 'Holdout root mean squared error'],
    ['mae', 'MAE', 'unit', 'Holdout mean absolute error']],
  'temporal.query_features': [['matched', 'matched_count', 'rows', 'Matching rows'], ['returned', 'returned', 'rows', 'Returned rows']],
  'cube.aggregate_rasters': [['valid', 'summary.n_valid', 'observations', 'Eligible pixel observations'],
    ['excludedQA', 'summary.n_excluded_qa', 'observations', 'QA exclusions'],
    ['noData', 'summary.n_nodata', 'observations', 'Missing pixel observations']],
  'trajectory.prepare': [['points', 'summary.points', 'points', 'Prepared points'], ['segments', 'summary.segments', 'segments', 'Track segments']],
  'network.build': [['weakComponents', 'qc.weak_components', 'components', 'Weakly connected components'],
    ['strongComponents', 'qc.strong_components', 'components', 'Strongly connected components']],
  'network.route': [['totalCost', 'total_cost', 'unit', 'Route cost'], ['arcs', 'arc_count', 'arcs', 'Traversed arcs']],
  'network.access': [['nodes', 'node_count', 'nodes', 'Returned reachable nodes']],
}
const triangles: Measurement = ['triangles', 'counts.triangles', 'triangles', 'Triangle count']
const vertices: Measurement = ['vertices', 'counts.vertices', 'vertices', 'Vertex count']
const geospatial: Record<string, Measurement[]> = {
  'three_d.analyze': [['distanceM', 'distance_m', 'm', 'Three-dimensional point distance']],
  'three_d.convert': [vertices, triangles],
  'three_d.convert_surface': [['vertices', 'vertexCount', 'vertices', 'Grid mesh vertices'],
    ['triangles', 'triangleCount', 'triangles', 'Grid mesh triangles']],
  'three_d.twin.project_state': [['current', 'counts.current', 'states', 'Current states'],
    ['missing', 'counts.missing', 'states', 'States without a matching observation']],
  'mesh.clean_triangles': [['vertices', 'statistics.outputVertices', 'vertices', 'Retained vertices'],
    ['triangles', 'statistics.outputFaces', 'triangles', 'Retained triangles'],
    ['boundaryEdges', 'statistics.afterEdges.boundaryEdges', 'edges', 'Open edges after cleanup']],
  'three_d.scene.compose': [['layers', 'counts.layers', 'layers', 'Scene layers'],
    ['visibleLayers', 'counts.visibleLayers', 'layers', 'Initially visible layers'],
    ['resources', 'counts.resources', 'files', 'Distinct packaged GLBs']],
  'three_d.tiles.validate': [['tiles', 'counts.tiles', 'tiles', 'Visited tiles'], vertices, triangles,
    ['maxBoundsOverrunM', 'counts.maxBoundsOverrunM', 'm', 'Maximum bounding volume overrun']],
  'gis_ext_pdal.run': [['points', 'pointCount', 'points', 'LAS point count'],
    ['minZM', 'statistics.Z.min', 'm', 'Minimum height'], ['maxZM', 'statistics.Z.max', 'm', 'Maximum height']],
  'geodesy.reference.geoid18_height': [['geoidHeightM', 'geoidHeightM', 'm', 'GEOID18 geoid height'],
    ['orthometricHeightM', 'orthometricHeightM', 'm', 'NAVD88 orthometric height']],
  'gnss.inspect_observation': [['epochs', 'statistics.epochsScanned', 'epochs', 'Inspected epochs'],
    ['satellites', 'statistics.satellitesSeen', 'satellites', 'Distinct satellites'],
    ['observations', 'statistics.observationsPresent', 'observations', 'Present observations']],
  'survey.adjust_network': [['points', 'statistics.pointCount', 'points', 'Network points'],
    ['maxAbsResidualM', 'statistics.maxAbsResidualM', 'm', 'Maximum absolute leveling residual']],
  'survey.setout_points': [['targets', 'statistics.targetCount', 'points', 'Setout targets'],
    ['maxDistanceM', 'statistics.maxDistanceM', 'm', 'Maximum horizontal distance']],
  'ext.rtklib.submit': [['solved', 'statistics.solvedEpochs', 'epochs', 'Solved GPS epochs'],
    ['unsolved', 'statistics.unsolvedEpochs', 'epochs', 'Unsolved GPS epochs']],
}
const thematic: Record<string, { schema: string; recipe?: string; statuses?: string[]; fields: Measurement[] }> = {
  'agriculture.nass.corn_calendar': {
    schema: 'gis-harness/nass-corn-calendar-result@1.0', recipe: 'nass_corn_weekly_calendar_v1',
    fields: [
      ['reportCount', 'reportCount', 'reports', 'Weekly progress reports'],
      ['missingReportWeeks', 'missingReportWeeks', 'weeks', 'Missing reporting weeks'],
    ],
  },
  'atmosphere.aeronet.daily_aod500': {
    schema: 'gis-harness/aeronet-aod500-daily-result@1.0', statuses: ['SUMMARIZED'],
    fields: [
      ['validCount', 'validCount', 'observations', 'Valid AOD observations'],
      ['missingCount', 'missingCount', 'observations', 'Missing AOD observations'],
    ],
  },
  'coastal_ocean.tide.compare': {
    schema: 'gis-harness/coastal-tide-pair-result@1.0', recipe: 'coops_verified_6min_acquisition_tide_pair_v1',
    fields: [
      ['sourceObservations', 'sourceObservations', 'observations', 'Source gauge observations'],
      ['maxDeltaMm', 'maxDeltaMm', 'mm', 'Allowed tide difference'],
    ],
  },
  'cryosphere.ims.snow_retreat': {
    schema: 'gis-harness/ims-snow-retreat-result@1.0', recipe: 'ims_4km_first_confirmed_snow_retreat_v1',
    fields: [
      ['snowFreeLandCount', 'counts.SNOW_FREE_LAND', 'days', 'Snow-free land days'],
      ['snowCoveredLandCount', 'counts.SNOW_COVERED_LAND', 'days', 'Snow-covered land days'],
    ],
  },
  'ecosystem.fluxnet.daily_nee': {
    schema: 'gis-harness/fluxnet-daily-nee-result@1.0', recipe: 'fluxnet2015_dd_nee_quality_gate_v1',
    fields: [
      ['includedCount', 'counts.INCLUDED', 'days', 'Included flux days'],
      ['lowQcCount', 'counts.LOW_QC', 'days', 'Days below quality threshold'],
    ],
  },
  'flood.cems.delineation_area': {
    schema: 'gis-harness/cems-flood-area-result@1.0', statuses: ['PARTIAL_GEOMETRY_QC', 'CHECKED'],
    fields: [
      ['featureCount', 'featureCount', 'features', 'Published flood features'],
      ['invalidGeometryCount', 'invalidGeometryCount', 'features', 'Invalid flood geometries'],
    ],
  },
  'forestry.neon.canopy_structure': {
    schema: 'gis-harness/neon-chm-result@1.0', recipe: 'neon_chm_height_strata_v1',
    fields: [
      ['atOrAbovePixels', 'atOrAbovePixels', 'cells', 'Canopy pixels meeting threshold'],
      ['belowPixels', 'belowPixels', 'cells', 'Canopy pixels below threshold'],
    ],
  },
  'geohazard.landslide.inventory': {
    schema: 'gis-harness/nasa-glc-inventory@1.0', statuses: ['MATCHED'],
    fields: [
      ['sourceRecords', 'sourceRecords', 'rows', 'Catalog records'],
      ['matchedRecords', 'matchedRecords', 'rows', 'Events in query'],
    ],
  },
  'geology.swir.aloh_depth': {
    schema: 'gis-harness/usgs-aloh-depth-result@1.0', statuses: ['MEASURED'],
    fields: [
      ['validCenterChannels', 'validCenterChannels', 'channels', 'Valid center channels'],
      ['peakBand', 'peakBand', 'index', 'Peak depth band index'],
    ],
  },
  'inland_water.chlorophyll.two_band': {
    schema: 'gis-harness/inland-water-chlorophyll-result@1.0', recipe: 'funil_2bda_hyperspectral_table6_v1',
    fields: [
      ['sampleCount', 'sampleCount', 'samples', 'Water samples'],
      ['estimatedCount', 'counts.ESTIMATED', 'samples', 'Chlorophyll estimates'],
    ],
  },
  'landcover.worldcover.harmonize': {
    schema: 'gis-harness/worldcover-result@1.0', recipe: 'worldcover_2021_v200_thematic_v1',
    fields: [
      ['classifiedPixels', 'classifiedPixels', 'cells', 'Classified land pixels'],
      ['mergedPixels', 'mergedPixels', 'cells', 'Pixels in merged classes'],
    ],
  },
  'soil.soilgrids.soc_depth_mean': {
    schema: 'gis-harness/soilgrids-soc-result@1.0', recipe: 'soilgrids_soc_mean_0_30_v1',
    fields: [
      ['completePixels', 'completePixels', 'cells', 'Complete soil profiles'],
      ['noDataPixels', 'noDataPixels', 'cells', 'Incomplete soil profiles'],
    ],
  },
  'urban.ghsl.built_surface': {
    schema: 'gis-harness/ghsl-built-surface-result@1.0', statuses: ['SUMMARIZED'],
    fields: [
      ['validCells', 'validCells', 'cells', 'Valid urban cells'],
      ['builtAreaM2', 'builtAreaM2', 'm²', 'Built surface area'],
    ],
  },
  'raster.forest_mask': {
    schema: 'gis-harness/vegetation-proxy-result@1.0', recipe: 'gdal_ndvi_vegetation_proxy_v1',
    fields: [
      ['matched', 'counts.matched', 'cells', 'Vegetation proxy matches'],
      ['unassessedPixels', 'unassessedPixels', 'cells', 'Unassessed pixels'],
    ],
  },
  'wildfire.mtbs.severity_area': {
    schema: 'gis-harness/mtbs-training-severity-area@1.0',
    fields: [
      ['featureCount', 'featureCount', 'features', 'Fire severity polygons'],
      ['year', 'year', 'year', 'Fire year'],
    ],
  },
}

function thematicResult(tool: string, native: Fields, identity: unknown) {
  const spec = thematic[tool]
  if (!spec || native.schema_id !== spec.schema || typeof native.receiptRef !== 'string'
    || !/^runs\/[\w-]+\/receipt\.json$/.test(native.receiptRef)
    || native.scienceStatus !== (tool === 'raster.forest_mask' ? 'EXPLORATORY_ONLY' : 'UNVERIFIED')) return false
  if (spec.recipe) {
    return native.recipe_id === spec.recipe && native.status === 'SUCCEEDED'
      && native.call_id === field(identity, 'callId') && native.session_id === field(identity, 'sessionId')
  }
  if (tool === 'wildfire.mtbs.severity_area') {
    return native.status === undefined && typeof native.fire === 'string' && native.layer === native.fire + '_Severity'
  }
  if (tool === 'flood.cems.delineation_area' && (typeof native.invalidGeometryCount !== 'number'
    || typeof native.featureCount !== 'number' || native.invalidGeometryCount > native.featureCount
    || (native.status === 'CHECKED') !== (native.invalidGeometryCount === 0))) return false
  return typeof native.status === 'string' && spec.statuses?.includes(native.status)
}

const remoteSensing: Record<string, { schema?: string; recipe: string; quantity?: string; fields: Measurement[] }> = {
  'raster.registration.evaluate': {
    schema: 'gis-harness/registration-diagnostic-result@1.0', recipe: 'gdal_gradient_translation_v1',
    fields: [
      ['acceptedWindows', 'accepted_windows', 'windows', 'Accepted local translation estimates'],
    ],
  },
  'rs.inspect_landsat_product': {
    recipe: 'usgs-landsat8-c2-level2-mtl-json@1',
    fields: [
      ['width', 'grid.width', 'px', 'Declared grid width'],
      ['height', 'grid.height', 'px', 'Declared grid height'],
    ],
  },
  'raster.quality_mask': {
    schema: 'gis-harness/quality-mask-result@1.0', recipe: 'gdal_declared_quality_v1',
    fields: [
      ['included', 'qualityCounts.included', 'cells', 'QA inclusions'],
      ['excluded', 'qualityCounts.excluded', 'cells', 'QA exclusions'],
      ['unknown', 'qualityCounts.unknown', 'cells', 'Unknown quality'],
    ],
  },
  'raster.radiometry.decode_surface_reflectance': {
    schema: 'gis-harness/landsat-sr-decode-result@1.0', recipe: 'landsat8_c2_sr_window_v1',
    fields: [
      ['validPixels', 'valid_pixels', 'cells', 'Decoded reflectance pixels'],
      ['fillPixels', 'fill_pixels', 'cells', 'Source fill pixels'],
    ],
  },
  'raster.texture.glcm_contrast': {
    schema: 'gis-harness/ndvi-texture-result@1.0', recipe: 'gdal_ndvi_glcm_contrast_v1',
    fields: [
      ['valid', 'counts.valid', 'cells', 'Supported texture windows'],
      ['nonzero', 'nonzeroPixels', 'cells', 'Nonzero contrast'],
    ],
  },
  'raster.reference_mask.prepare': {
    schema: 'gis-harness/reference-mask-result@1.0', recipe: 'gdal_reference_mask_v1',
    fields: [
      ['mapped', 'counts.mapped', 'cells', 'Mapped reference labels'],
      ['unknown', 'counts.unknown', 'cells', 'Unknown labels'],
    ],
  },
  'raster.classification.agreement': {
    schema: 'gis-harness/label-agreement-result@1.0', recipe: 'gdal_label_agreement_v1',
    fields: [
      ['paired', 'overall.paired', 'cells', 'Paired labels'],
      ['matching', 'overall.matching', 'cells', 'Matching labels'],
      ['agreement', 'overall.agreement', '1', 'Fraction of paired labels in agreement'],
    ],
  },
  'raster.detect_template': {
    schema: 'gis-harness/landsat-template-result@1.0', recipe: 'landsat_sr_b4_template_sad_v1',
    fields: [
      ['eligibleWindows', 'eligibleWindows', 'windows', 'Valid fixed-scale windows'],
      ['candidates', 'candidateCount', 'windows', 'Windows meeting the DN threshold'],
      ['templateMatches', 'detectionCount', 'boxes', 'Retained template matches'],
    ],
  },
  'raster.segment_regions': {
    schema: 'gis-harness/ndvi-region-result@1.0', recipe: 'gdal_ndvi_region_components_v1',
    fields: [
      ['objects', 'objectCount', 'regions', 'Connected NDVI regions'],
      ['assigned', 'assignedPixels', 'cells', 'Assigned pixels'],
      ['adjacentPairs', 'adjacencyCount', 'pairs', 'Adjacent region pairs'],
    ],
  },
  'raster.change_detect': {
    schema: 'gis-harness/ndvi-change-result@1.0', recipe: 'gdal_ndvi_delta_v1',
    fields: [
      ['negative', 'counts.negative', 'cells', 'Negative threshold class'],
      ['between', 'counts.between', 'cells', 'Between thresholds'],
      ['positive', 'counts.positive', 'cells', 'Positive threshold class'],
    ],
  },
  'raster.time_series.summarize': {
    schema: 'gis-harness/ndvi-series-result@1.0', recipe: 'gdal_ndvi_series_ols_v1',
    fields: [
      ['fitted', 'fitPixels', 'cells', 'Pixels with an NDVI trend'],
      ['insufficient', 'insufficientPixels', 'cells', 'Insufficient observations'],
    ],
  },
  'spectral.match_angle': {
    schema: 'gis-harness/reflectance-angle-result@1.0', recipe: 'sam_shared_bands_v1',
    fields: [
      ['bandsUsed', 'bandsUsed', 'bands', 'Retained spectral bands'],
      ['returned', 'returned', 'spectra', 'Returned angle matches'],
    ],
  },
  'lidar.gedi.rx_waveform': {
    schema: 'gis-harness/gedi-rx-result@1.0', recipe: 'gedi_l1b_rx_window_v1',
    fields: [
      ['sampleCount', 'sampleCount', 'bins', 'Receive waveform length'],
      ['peakBin', 'peakBinZeroBased', 'index', 'Zero-based peak bin'],
    ],
  },
  'raster.sar.gamma0_to_db': {
    schema: 'gis-harness/opera-rtc-db-result@1.0', recipe: 'opera_rtc_gamma0_power_to_db_v1',
    quantity: 'GAMMA0_BACKSCATTER',
    fields: [
      ['valid', 'counts.valid', 'cells', 'Valid gamma zero in decibels'],
      ['outside', 'counts.outside', 'cells', 'Outside coverage'],
    ],
  },
  'raster.thermal.decode_surface_temperature': {
    schema: 'gis-harness/landsat-temperature-result@1.0', recipe: 'landsat8_c2_l2sp_temperature_with_uncertainty_v1',
    quantity: 'SURFACE_TEMPERATURE',
    fields: [
      ['valid', 'counts.valid', 'cells', 'Valid surface temperatures'],
      ['aboveLimit', 'counts.uncertaintyAboveLimit', 'cells', 'Uncertainty above limit'],
    ],
  },
}
const rasterCounts: Measurement[] = [
  ['sourceValidCells', 'sourceValidCells', 'cells', 'Valid input cells'],
  ['validCells', 'validCells', 'cells', 'Valid filtered cells'],
]
const returned: Measurement = ['returnedCount', 'returnedCount', 'rows', 'Rows returned after the limit']
const engines: Record<string, Measurement[]> = {
  'gis_ext_qgis_processing.run': [['fileBytes', 'output.sizeBytes', 'bytes', 'Verified QGIS Processing output length']],
  'gis_ext_grass_gis.run': rasterCounts,
  'gis_ext_saga_gis.run': rasterCounts,
  'gis_ext_whitebox.run': rasterCounts,
  'gis_ext_otb.run': rasterCounts,
  'gis_spatial_db.query': [returned],
  'gis_ext_postgis.query': [returned, ['checkedPoints', 'checkedPoints', 'points', 'Points checked against the approved dataset']],
}

function engineResult(tool: string, r: Fields) {
  if (r.success !== true || r.tool !== tool || !r.callId || !r.sessionId || r.scientificValidation !== 'UNVERIFIED') return false
  if (tool === 'gis_ext_qgis_processing.run') {
    const path = field(r.output, 'path')
    return r.pluginVersion === '0.1.0' && field(r.qc, 'status') === 'PASS'
      && field(r.backend, 'providerId') === 'qgis-processing' && digest(field(r.backend, 'schemaHash'))
      && digest(field(r.backend, 'identity')) && digest(field(r.input, 'sha256')) && digest(field(r.output, 'sha256'))
      && digest(r.assetSnapshotDigest) && digest(r.recipeSha256) && digest(r.parametersHash)
      && (r.recipeId === null || (typeof r.recipeId === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(r.recipeId)))
      && typeof path === 'string' && /\.(?:gpkg|tiff?)$/iu.test(path)
  }
  if (tool === 'gis_spatial_db.query') {
    return r.semanticCapability === 'spatial_db.approved_dataset_query.v1' && r.schemaVersion === '1'
      && field(r.query, 'templateId') === 'approved_attributes_v1' && field(r.qc, 'status') === 'PASS'
      && field(r.execution, 'state') === 'completed' && digest(field(r.source, 'sourceHash'))
      && !!field(r.artifact, 'path') && digest(field(r.artifact, 'sha256'))
      && Array.isArray(r.rows) && r.rows.length === r.returnedCount
  }
  if (r.qc !== 'PASS' || !digest(r.outputSha256) || !digest(r.receiptSha256)
    || typeof r.receipt !== 'string' || !/^runs\/[\w-]+\/receipt\.json$/.test(r.receipt)) return false
  const postgis = tool === 'gis_ext_postgis.query'
  if (r.output !== r.receipt.replace('receipt.json', postgis ? 'matches.json' : 'filtered.tif')) return false
  if (postgis) {
    return r.queryId === 'points_within_radius_v1' && r.srid === 26918 && Array.isArray(r.matchedIds)
      && r.matchedIds.length === r.returnedCount && typeof r.checkedPoints === 'number' && r.checkedPoints >= r.returnedCount
  }
  const grass = tool === 'gis_ext_grass_gis.run'
  const grid = grass ? r.region : r.grid
  const rows = field(grid, 'rows')
  const cols = field(grid, 'cols')
  if (typeof rows !== 'number' || typeof cols !== 'number' || field(grid, 'crs') !== 'EPSG:26918'
    || typeof r.sourceValidCells !== 'number' || typeof r.validCells !== 'number'
    || Math.max(r.sourceValidCells, r.validCells) > rows * cols) return false
  if (grass) return r.moduleId === 'r.neighbors' && r.recipe === 'focal_median_3x3_v1'
  if (r.nodataPolicy !== 'STRICT_VALID_NEIGHBOURHOOD' || r.validCells > r.sourceValidCells) return false
  switch (tool) {
    case 'gis_ext_saga_gis.run': return r.algorithmId === 'grid_filter:0:smooth_circle'
    case 'gis_ext_whitebox.run': return r.toolName === 'RangeFilter'
    case 'gis_ext_otb.run': return r.applicationId === 'EdgeExtraction'
    default: return false
  }
}

const images: Measurement = ['image_count', 'image_count', 'images', 'Processed images']
const photo: Record<string, Measurement[]> = {
  'photo.camera.inspect': [['images', 'images.length', 'images', 'Inspected JPEGs']],
  'photo.quality.pose_audit': [['registeredImages', 'registeredImages', 'images', 'Registered images'],
    ['missingImages', 'missingImages', 'images', 'Missing registrations']],
  'photo.match_features': [['mutual', 'mutual', 'matches', 'Mutual matches'], ['inliers', 'inliers', 'matches', 'Homography inliers']],
  'photo.prepare_mvs': [images, ['sparse_points', 'sparse_points', 'points', 'Sparse points'],
    ['observations', 'observations', 'observations', 'Remapped observations']],
  'photo.ortho_process': [['valid_pixels', 'valid_pixels', 'pixels', 'Covered pixels'],
    ['uncovered_pixels', 'uncovered_pixels', 'pixels', 'Uncovered pixels'], ['overlap_pixels', 'overlap_pixels', 'pixels', 'Overlapping pixels']],
  'ext.colmap.match_database': [images, ['keypoints', 'keypoints', 'points', 'Detected keypoints'],
    ['verified_pairs', 'verified_pairs', 'pairs', 'Verified image pairs'], ['inliers', 'inliers', 'matches', 'Geometric inliers']],
  'ext.opendronemap.inspect_dataset': [images, ['total_pixels', 'total_pixels', 'pixels', 'Inspected pixels']],
}

function photoResult(tool: string, r: Fields, identity: unknown) {
  if (tool === 'photo.quality.pose_audit') {
    return r.schema_id === 'gis-harness/colmap-pose-quality@1.0' && !!r.receiptRef && !!r.posesRef
      && r.externalAccuracy === 'NOT_EVALUATED' && r.reprojection === 'NO_OBSERVATIONS'
      && typeof r.registeredImages === 'number' && typeof r.missingImages === 'number'
      && r.expectedImages === r.registeredImages + r.missingImages
      && r.status === (r.missingImages ? 'PARTIAL_REGISTRATION' : 'COMPLETE_REGISTRATION')
  }
  const source = tool === 'photo.camera.inspect' ? r.receipt : r
  if (r.status !== 'SUCCEEDED' || r.scientific_validation !== 'UNVERIFIED'
    || field(source, 'call_id') !== field(identity, 'callId') || field(source, 'session_id') !== field(identity, 'sessionId')) return false
  if (tool === 'photo.camera.inspect') {
    return r.detail === 'intake' && field(source, 'tool') === tool && field(r.backend, 'name') === 'ExifTool'
      && Array.isArray(r.images) && r.images.length > 0 && r.images.every(item => digest(field(field(item, 'source'), 'sha256')))
  }
  if (!r.receipt_ref || !r.dataset_ref) return false
  switch (tool) {
    case 'photo.match_features':
      return r.schema_id === 'gis-harness/photo-match-result@1.0' && r.recipe_id === 'sift_homography_cpu_v1'
        && r.device === 'CPU' && !!r.points_ref && typeof r.inliers === 'number' && typeof r.mutual === 'number' && r.inliers <= r.mutual
    case 'photo.prepare_mvs':
      return r.schema_id === 'gis-harness/mvs-preparation-result@1.0' && r.recipe_id === 'colmap_mvs_preparation_v1'
        && r.device === 'CPU' && !!r.workspace_ref && r.frame === 'LOCAL_COLMAP_ARBITRARY_SCALE'
    case 'photo.ortho_process':
      return r.schema_id === 'gis-harness/ortho-mosaic-result@1.0' && r.recipe_id === 'gdal_rgb_mosaic_v1'
        && r.mode === 'MOSAIC_GEOREFERENCED' && !!r.mosaic_ref
    case 'ext.colmap.match_database':
      return r.schema_id === 'gis-harness/colmap-match-result@1.0' && r.recipe_id === 'match_database_cpu_v1'
        && r.device === 'CPU' && !!r.database_ref
    case 'ext.opendronemap.inspect_dataset':
      return r.schema_id === 'gis-harness/odm-dataset-result@1.0' && r.operation === 'dataset' && !!r.dataset_artifact_ref
    default: return false
  }
}

const sources: Record<string, Measurement[]> = {
  ...photo,
  ...engines,
  ...geospatial,
  ...analytical,
  'vector.reproject': [['featureCount', 'qc.featureCount', 'features', 'Reprojected features']],
  'vector.overlay.difference': [feature],
  'vector.overlay.erase': [feature],
  'vector.overlay.intersection': [feature],
  'vector.overlay.union': [feature],
  'vector.geometry.measure': [feature, ['areaM2', 'report.totals.area_m2', 'm²', 'Total polygon area'],
    ['perimeterM', 'report.totals.perimeter_m', 'm', 'Total perimeter']],
  'vector.geometry.repair': [feature, ['repaired', 'report.repaired', 'features', 'Repaired features']],
  'vector.geometry.simplify': [feature],
  'raster.prepare_pair': [covered],
  'raster.warp_to_grid': [covered],
  'raster.clip_by_polygon': [covered],
  'raster.mask_reclass': [['validCells', 'qc.valid', 'cells', 'Classified cells']],
  'raster.classify_regions': [['validCells', 'qc.validPixels', 'cells', 'Valid output pixels']],
  'raster.sample_points': [['rows', 'summary.rows', 'rows', 'Sample table rows']],
  'terrain.surface_model': [['validCells', 'result.validCells', 'cells', 'Valid comparison cells']],
  'terrain.visibility': [['visibleCells', 'domain.visibleCells', 'cells', 'Cells visible from the observer']],
  'hydro.flood_scenario': [['floodedCells', 'summary.wettedCellCount', 'cells', 'Connected flooded cells'],
    ['floodedAreaM2', 'summary.wettedAreaM2', 'm²', 'Connected flooded area']],
  'map.assets.import_maki': [['importedSymbols', 'importedSymbols', 'symbols', 'Published SVG symbols']],
  'map.statistics.area_legend': [['recordCount', 'recordCount', 'rows', 'Classified records'],
    ['actualClasses', 'actualClasses', 'classes', 'Legend intervals']],
  'map.produce': [['width', 'map.width', 'px', 'Map width'], ['height', 'map.height', 'px', 'Map height']],
  'workspace.reference': [reference],
  'workspace.resolve': [reference],
  'workspace.initializeDirectory': [['created', 'operation', 'boolean', 'README created']],
  'project.create': [['available', 'access', 'boolean', 'Workspace access granted']],
  'project.session': [['attached', 'action', 'boolean', 'Session attached']],
}

function field(raw: unknown, key: string): unknown {
  return raw && typeof raw === 'object' && Object.hasOwn(raw, key) ? (raw as Fields)[key] : undefined
}

function digest(value: unknown) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function geospatialResult(tool: string, r: Fields, identity: unknown) {
  const passed = (key: string) => field(r.qc, key) === 'PASS'
  if (r.ok === false) return false
  if (tool === 'three_d.analyze') return !!r.artifact_ref && passed('structural') && passed('numerical')
  if (tool === 'three_d.convert') return r.ok === true && digest(r.model_revision) && passed('geometry_readback') && passed('schema')
  if (tool === 'gis_ext_pdal.run') return r.success === true && r.qc === 'PASS' && r.verticalUnit === 'm'
    && r.recipeId === 'las_xyz_stats_v1' && digest(r.receiptSha256) && field(field(r.statistics, 'Z'), 'count') === r.pointCount
  if (tool.startsWith('three_d.')) {
    if (r.ok !== true || r.call_id !== field(identity, 'callId') || r.session_id !== field(identity, 'sessionId') || !r.receipt_ref) return false
    switch (tool) {
      case 'three_d.convert_surface': return digest(r.sha256) && digest(r.sourceSha256)
      case 'three_d.scene.compose': return passed('resourceClosure') && passed('camera') && digest(r.scene_revision)
      case 'three_d.tiles.validate': return passed('bounds') && passed('closure') && digest(r.tileset_revision)
      case 'three_d.twin.project_state': return passed('projectionReadback') && digest(r.bundle_revision)
      default: return false
    }
  }
  if (!r.receiptRef) return false
  switch (tool) {
    case 'mesh.clean_triangles': return r.schema_id === 'gis-harness/obj-triangle-cleanup@1.0' && !!r.meshRef
    case 'geodesy.reference.geoid18_height': return r.schema_id === 'gis-harness/geoid18-height@1.0'
      && r.model === 'GEOID18' && r.verticalDatum === 'NAVD88' && r.unit === 'm'
    case 'gnss.inspect_observation': return r.schema_id === 'gis-harness/gnss-observation-inspection@1.0'
      && field(r.checks, 'headerConsistency') === 'PASS' && field(r.checks, 'epochSequence') === 'PASS'
    case 'survey.adjust_network': return r.schema_id === 'gis-harness/leveling-adjustment@1.0' && !!r.adjustmentRef
    case 'survey.setout_points': return r.schema_id === 'gis-harness/survey-local-setout@1.0' && !!r.setoutRef
    case 'ext.rtklib.submit': return r.schema_id === 'gis-harness/rtklib-single@1.0' && !!r.positionsRef && !!r.solutionRef
    default: return false
  }
}

function analyticalResult(tool: string, r: Fields, identity: unknown) {
  if ((r.call_id !== undefined && r.call_id !== field(identity, 'callId'))
    || (r.session_id !== undefined && r.session_id !== field(identity, 'sessionId'))) return false
  switch (tool) {
    case 'spatial.interpolate':
      return r.status === 'exploratory' && digest(r.manifestSha256) && digest(r.sourceSha256)
        && field(field(r.cv, 'metrics'), 'coverage') === r.coverage
    case 'spatial.weights.inspect':
      return typeof r.source === 'string' && (r.method === 'queen' || r.method === 'rook')
    case 'spatial.pattern.analyze':
      return field(r.analysis, 'statistic') === 'moran_global' && r.scientific_validation === 'UNVERIFIED'
    case 'temporal.query_features':
      return digest(field(r.dataset_identity, 'sha256')) && Array.isArray(r.features) && r.features.length === r.returned
    case 'spatial.regression.prepare_from_samples':
      return r.schema_id === 'regression-prepared/1' && digest(r.receipt_sha256)
    case 'spatial.regression.validate':
      return r.schema_id === 'regression-validation/1' && digest(r.receipt_sha256) && digest(field(r.residuals, 'sha256'))
    case 'spatial.regression.fit':
      return r.schema_id === 'regression-result/1' && r.status === 'completed' && r.model === 'ols_hc3' && !!r.call_id && !!r.session_id
    case 'trajectory.prepare':
    case 'cube.aggregate_rasters':
      return r.status === 'SUCCEEDED' && r.scientific_status === 'UNVERIFIED' && typeof r.manifest === 'string'
        && (tool === 'trajectory.prepare' ? !!r.output_dir : !!r.cube)
    case 'network.build':
      return r.status === 'SUCCEEDED' && field(r.qc, 'structural') === 'PASS' && digest(field(r.graph, 'manifest_sha256'))
    default:
      return r.schema_id === 'gis-harness/' + tool.replace('.', '-') + '-result@1.0'
        && r.status === 'SUCCEEDED' && !!r.call_id && !!r.session_id && (r.unit === 'm' || r.unit === 's')
  }
}

/**
 * Bind a native result to its workbench dispatch. Remote sensing cards preserve the source's
 * scientific status, require the reviewed physical quantity where declared, and omit the
 * agreement fraction when no labels can be paired.
 * @param native - Rendered native fields without the workbench additions.
 * @param identity - Host tool, session and call identifiers.
 * @returns Bound facts for supported operations, absent for other variants or incomplete results.
 */
export function nativeFacts(native: Fields, identity: unknown): VerifiedFact[] | undefined {
  const tool = field(identity, 'tool')
  if (typeof tool !== 'string' || (!Object.hasOwn(sources, tool) && !Object.hasOwn(remoteSensing, tool)
    && !Object.hasOwn(thematic, tool))
    || native.composite !== undefined || native.error !== undefined
    || native.success === false || native.receiptVersion !== undefined) return
  const remote = remoteSensing[tool]
  const fields = thematic[tool]?.fields ?? remote?.fields ?? sources[tool]
  if (!fields?.length) return
  const plugin = gisCapability(tool)?.id
  if (!plugin || field(identity, 'plugin') !== plugin) return
  for (const key of ['sessionId', 'callId', 'tool', 'plugin']) {
    const expected = field(identity, key)
    if (!expected || typeof expected !== 'string') return
    for (const row of [native, native.context, native.receipt]) {
      const actual = field(row, key)
      if (actual !== undefined && actual !== expected && !(tool === 'project.session' && key === 'sessionId')) return
    }
  }
  if (Object.hasOwn(thematic, tool)) {
    if (!thematicResult(tool, native, identity)) return
  } else if (remote) {
    if (native.status !== 'SUCCEEDED' || (remote.quantity !== undefined && native.quantity !== remote.quantity)) return
    if (tool === 'rs.inspect_landsat_product') {
      if (native.profile !== remote.recipe || !digest(native.input_sha256) || !digest(native.receipt_sha256)
        || !native.receipt_ref) return
    } else {
      if (native.schema_id !== remote.schema || native.recipe_id !== remote.recipe
        || native.call_id !== field(identity, 'callId') || native.session_id !== field(identity, 'sessionId')
        || !(native.receiptRef ?? native.receipt_ref)) return
      if (tool === 'spectral.match_angle' && !digest(native.receiptSha256)) return
      if (tool === 'raster.classification.agreement') {
        const paired = field(native.overall, 'paired')
        const matching = field(native.overall, 'matching')
        if (typeof paired !== 'number' || typeof matching !== 'number' || matching > paired
          || field(native.overall, 'agreement') !== (paired ? matching / paired : null)) return
      }
    }
  } else if (Object.hasOwn(photo, tool)) {
    if (!photoResult(tool, native, identity)) return
  } else if (Object.hasOwn(engines, tool)) {
    if (!engineResult(tool, native)) return
  } else if (Object.hasOwn(geospatial, tool)) {
    if (!geospatialResult(tool, native, identity)) return
  } else if (Object.hasOwn(analytical, tool)) {
    if (!analyticalResult(tool, native, identity)) return
  } else if (tool.startsWith('project.')) {
    if (typeof native.workspaceId !== 'string' || !native.workspaceId) return
  } else if (tool.startsWith('workspace.')) {
    if (!field(native.receipt, 'callId') || !field(native.receipt, 'sessionId')) return
  } else {
    if (tool !== 'map.assets.import_maki' && tool !== 'map.statistics.area_legend'
      && (native.success !== true || native.tool !== tool)) return
    const qc = native.qc
    for (const key of ['readbackPassed', 'readbackVerified', 'passed', 'operationCheck', 'operationPassed', 'sourceMatch']) {
      if (field(qc, key) === false) return
    }
    const primary: unknown = Array.isArray(native.files)
      ? native.files.find(item => field(item, 'path') === field(native.output, 'image'))
      : field(native.outputs, 'relativeDepth') ?? native.output
    const digest = field(primary, 'sha256')
    if (!field(primary, 'path') || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) return
  }
  const readbackHash = createHash('sha256').update(JSON.stringify([identity, native])).digest('hex')
  const facts: VerifiedFact[] = []
  for (const [name, sourceField, measure, definition] of fields) {
    const unit = measure === 'unit' ? native.unit : measure
    if (typeof unit !== 'string' || !unit) return
    const raw = sourceField.split('.').reduce<unknown>(field, native)
    if (tool === 'raster.classification.agreement' && name === 'agreement' && raw === null) continue
    if (raw === undefined && tool === 'vector.geometry.measure' && name !== 'featureCount') continue
    let value: boolean | number
    if (name === 'created' && raw === 'create') value = true
    else if (name === 'available' && (raw === 'available' || raw === 'unauthorized')) value = raw === 'available'
    else if (name === 'attached' && (raw === 'attach' || raw === 'detach')) value = raw === 'attach'
    else if (['geoidHeightM', 'orthometricHeightM', 'minZM', 'maxZM'].includes(name)
      && typeof raw === 'number' && Number.isFinite(raw)) value = raw
    else if (measure === '1' && typeof raw === 'number' && Number.isFinite(raw)
      && (name === 'moranI' || (raw >= 0 && raw <= 1))) value = raw
    else if (measure !== '1' && unit !== 'boolean' && typeof raw === 'number' && raw >= 0 && Number.isFinite(raw)
      && (measure === 'unit' || unit === 'm²' || unit === 'm' || Number.isSafeInteger(raw))) value = raw
    else return
    facts.push({ name, value, unit, definition, formulaVersion: '1', sourceField, readbackHash })
  }
  return facts
}
