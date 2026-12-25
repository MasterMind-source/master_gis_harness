/** Measurements from successful native tool results, independent of delivery permissions. */
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { auditedProducer, gisCapability } from './capabilities.ts'
import type { VerifiedFact } from './facts.ts'
import type capabilities from './capabilities.generated.ts'

type Fields = Record<string, unknown>
type Measurement = [string, string, string, string]
const feature: Measurement = ['featureCount', 'output.count', 'features', 'Published features']
const covered: Measurement = ['coveredPixelCenters', 'qc.coveredPixelCenters', 'cells', 'Covered pixel centers']
const reference: Measurement = ['fileBytes', 'ref.bytes', 'bytes', 'Referenced file length']
const samples: Measurement = ['samples', 'n', 'rows', 'Sample count']
const analytical = {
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
} satisfies Record<string, Measurement[]>
const triangles: Measurement = ['triangles', 'counts.triangles', 'triangles', 'Triangle count']
const vertices: Measurement = ['vertices', 'counts.vertices', 'vertices', 'Vertex count']
const geospatial = {
  'three_d.analyze': [['distanceM', 'distance_m', 'm', 'Three-dimensional point distance']],
  'three_d.convert': [vertices, triangles],
  'three_d.convert_surface': [['vertices', 'vertexCount', 'vertices', 'Grid mesh vertices'],
    ['triangles', 'triangleCount', 'triangles', 'Grid mesh triangles']],
  'three_d.twin.project_state': [['current', 'counts.current', 'states', 'Current states'],
    ['missing', 'counts.missing', 'states', 'States without a matching observation']] satisfies [Measurement, Measurement],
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
} satisfies Record<string, Measurement[]>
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
  'dataset.schema_validate': [['checkedFeatures', 'schemaReport.checkedFeatures', 'features', 'Features checked against the schema'],
    ['validationPassed', 'validationStatus', 'boolean', 'Declared schema checks passed']],
  'vector.buffer': [feature, ['areaM2', 'report.areaM2', 'm²', 'Sum of buffer feature areas']],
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
  'raster.zonal_statistics': [['zoneBandRows', 'results.length', 'rows', 'Zone and band results']],
  'raster.sample_points': [['rows', 'summary.rows', 'rows', 'Sample table rows']],
  'terrain.surface_model': [['validCells', 'result.validCells', 'cells', 'Valid comparison cells']],
  'terrain.visibility': [['visibleCells', 'domain.visibleCells', 'cells', 'Cells visible from the observer']],
  'hydro.flood_scenario': [['floodedCells', 'summary.wettedCellCount', 'cells', 'Connected flooded cells'],
    ['floodedAreaM2', 'summary.wettedAreaM2', 'm²', 'Connected flooded area']],
  'map.assets.import_maki': [['importedSymbols', 'importedSymbols', 'symbols', 'Published SVG symbols']],
  'map.statistics.chart': [['observations', 'summary.n', 'observations', 'Chart observations']],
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
 * Bind a native result to its workbench dispatch. Schema checks bind the source digest and
 * distinguish completed validation from passing findings. Buffers require output readback.
 * Remote sensing cards preserve the source's
 * scientific status, require the reviewed physical quantity where declared, and omit the
 * agreement fraction when no labels can be paired.
 * @param native - Rendered native fields without the workbench additions.
 * @param identity - Host tool, session and call identifiers.
 * @param historical - Permit validation of an existing workbench card over a nested producer card.
 * @returns Bound facts for supported operations, absent for other variants or incomplete results.
 */
export function nativeFacts(native: Fields, identity: unknown, historical = false): VerifiedFact[] | undefined {
  const tool = field(identity, 'tool')
  if (typeof tool !== 'string' || (!Object.hasOwn(sources, tool) && !Object.hasOwn(remoteSensing, tool)
    && !Object.hasOwn(thematic, tool))
    || native.composite !== undefined || native.error !== undefined
    || native.success === false || native.receiptVersion !== undefined
    || (!historical && field(native.evidence, 'receiptVersion') === 'gis.receipt.v2')) return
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
  if (tool === 'dataset.schema_validate' || tool === 'vector.buffer') {
    const version = auditedProducer(tool)?.version
    const schema = tool === 'dataset.schema_validate'
    const source = schema ? native.source : native.input
    if (!version || native.pluginVersion !== version || native.toolVersion !== version || native.schemaVersion !== 1
      || native.success !== true || native.tool !== tool || !invocation(native, tool, identity)
      || !relativeFile(field(source, 'path')) || !digest(field(source, 'sha256'))
      || native.artifacts !== undefined || native.outputs !== undefined || native.files !== undefined) return
    if (schema) {
      if (native.output !== undefined || native.plugin !== undefined) return
    } else if (native.plugin !== plugin || !relativeFile(field(native.output, 'path')) || !digest(field(native.output, 'sha256'))
      || !['readbackPassed', 'operationPassed', 'validGeometry', 'featureCountMatches', 'fieldSchemaMatches']
        .every(key => field(native.qc, key) === true)) return
  } else if (Object.hasOwn(thematic, tool)) {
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
  } else if (tool === 'map.statistics.chart') {
    if (native.schema_id !== 'gis-harness/statistical-chart-receipt@1.0' || !invocation(native, tool, identity) ||
      field(native.qc, 'status') !== 'PASSED' || field(native.qc, 'readbackPassed') !== true ||
      !publishedFile(native.chartMetadata) || !Array.isArray(native.outputs) || !native.outputs.length ||
      native.outputs.some(file => !publishedFile(file))) return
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
    if (name === 'validationPassed' && (raw === 'passed' || raw === 'failed')) value = raw === 'passed'
    else if (name === 'created' && raw === 'create') value = true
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

type ProducerReceipt = {
  fields: readonly Measurement[]
  path?: string
  suffix?: string
  nested?: boolean
}

type NativeTool = {
  [K in keyof typeof capabilities]: typeof capabilities[K] extends {
    receiptVersion: 2
    profile: 'native-v2' | 'transition' | 'closure'
  } ? K : never
}[keyof typeof capabilities]

const producerReceipts = {
  'three_d.analyze': { nested: true, path: 'output_artifact_ref', suffix: '/result.json', fields: [
    ['distanceM', 'distance_m', 'm', 'Three-dimensional point distance'],
    ['horizontalM', 'horizontal_m', 'm', 'Horizontal point distance'],
    ['verticalDeltaM', 'delta_z_m', 'm', 'Right point height minus left point height'],
  ] },
  'three_d.convert': { nested: true, path: 'coordinate_context_ref', fields: [
    ['vertices', 'counts.vertices', 'vertices', 'Round-trip model vertices'],
    ['triangles', 'counts.triangles', 'triangles', 'Round-trip model triangles'],
  ] },
  'three_d.convert_surface': { nested: true, path: 'artifact_ref', fields: [
    ['vertices', 'vertexCount', 'vertices', 'Grid mesh vertices'],
    ['triangles', 'triangleCount', 'triangles', 'Grid mesh triangles'],
    ['coordinateErrorM', 'coordinateErrorM', 'm', 'Maximum float32 coordinate discrepancy'],
  ] },
  'mesh.clean_triangles': { nested: true, path: 'meshRef', fields: geospatial['mesh.clean_triangles'] },
  'three_d.twin.project_state': { nested: true, path: 'projection_ref', fields: [
    ...geospatial['three_d.twin.project_state'].slice(0, 1),
    ['stale', 'counts.stale', 'states', 'States older than their freshness limit'],
    geospatial['three_d.twin.project_state'][1],
    ['conflicts', 'counts.conflicts', 'states', 'States with conflicting values at the latest instant'],
  ] },
  'three_d.scene.compose': { nested: true, path: 'scene_ref', fields: [
    ['layers', 'layers.length', 'layers', 'Scene layers'],
    ['visibleLayers', 'layers', 'layers', 'Initially visible layers'],
    ['resources', 'resources.length', 'files', 'Distinct packaged GLBs'],
  ] },
  'three_d.tiles.validate': { nested: true, path: 'artifact_ref', fields: [
    ['tiles', 'counts.tiles', 'tiles', 'Visited tiles'],
    ['vertices', 'counts.vertices', 'vertices', 'Decoded positions'],
    ['triangles', 'counts.triangles', 'triangles', 'Decoded triangles'],
    ['maxBoundsOverrunM', 'counts.maxBoundsOverrunM', 'm', 'Maximum bounding volume overrun'],
  ] },
  'three_d.web.prepare_viewer': { nested: true, path: 'viewer_ref', fields: [
    ['vertices', 'counts.vertices', 'vertices', 'Decoded model positions'],
    ['triangles', 'counts.triangles', 'triangles', 'Decoded model triangles'],
  ] },
  'gnss.inspect_observation': { path: 'inspectionRef', fields: [
    ['epochs', 'statistics.epochsScanned', 'epochs', 'Inspected GPS observation epochs'],
    ['missingObservations', 'statistics.observationsMissing', 'observations', 'Missing declared observations'],
    ['lossOfLockObservations', 'statistics.phaseLossOfLockBit0', 'observations', 'Nonmissing carrier phases with loss-of-lock bit zero set'],
    ['complete', 'statistics.complete', '1', 'Inspection reached end of input'],
  ] },
  'survey.adjust_network': { path: 'adjustmentRef', fields: [
    ['points', 'statistics.pointCount', 'points', 'Checked leveling network points'],
    ['degreesOfFreedom', 'statistics.degreesOfFreedom', '1', 'Observation count minus unknown height count'],
    ['maxAbsResidualM', 'statistics.maxAbsResidualM', 'm', 'Largest absolute adjusted-minus-observed height difference'],
  ] },
  'survey.setout_points': { path: 'setoutRef', fields: [
    ['targets', 'statistics.targetCount', 'points', 'Checked setout target rows'],
    ['shortestDistanceM', 'statistics.minDistanceM', 'm', 'Shortest horizontal grid distance'],
    ['longestDistanceM', 'statistics.maxDistanceM', 'm', 'Longest horizontal grid distance'],
  ] },
  'hydro.flood_scenario': { path: 'outputs.relativeDepth.path', fields: [
    ['floodedCells', 'summary.wettedCellCount', 'cells', 'Eight-connected wet cells below the water level'],
    ['wettedAreaM2', 'summary.wettedAreaM2', 'm2', 'Wet cells multiplied by projected pixel area'],
    ['maxDepth', 'summary.maxDepth', 'm', 'Maximum stored relative depth'],
    ['boundaryTruncated', 'qc.boundaryTruncated', '1', 'Wet cells touch a grid edge or NoData'],
  ] },
  'terrain.derive': { fields: [
    ['validCells', 'domain.validCells', 'cells', 'Cells with checked Horn derivatives'],
    ['nodataCells', 'domain.nodataCells', 'cells', 'Cells without an output angle'],
    ['minimumDegrees', 'domain.minimumDegrees', 'degree', 'Minimum stored angle'],
    ['maximumDegrees', 'domain.maximumDegrees', 'degree', 'Maximum stored angle'],
  ] },
  'pointcloud.filter': { fields: [
    ['retainedPoints', 'output.pointCount', 'points', 'Points read from the checked LAS'],
    ['removedPoints', 'removed', 'points', 'Input point count minus retained point count'],
  ] },
  'photo.camera.inspect': { nested: true, fields: [
    ['images', 'images.length', 'images', 'JPEG frames checked against ExifTool dimensions'],
  ] },
  'photo.ortho_process': { nested: true, path: 'mosaic_ref', fields: [
    ['valid_pixels', 'valid_pixels', 'pixels', 'Covered cells read from the GeoTIFF alpha band'],
    ['uncovered_pixels', 'uncovered_pixels', 'pixels', 'Uncovered cells read from the GeoTIFF alpha band'],
    ['overlap_pixels', 'overlap_pixels', 'pixels', 'Cells covered by at least two input tiles'],
  ] },
  'photo.prepare_mvs': { nested: true, path: 'workspace_ref', fields: [
    ['sparse_points', 'sparse_points', 'points', 'Sparse points preserved in the reopened COLMAP model'],
    ['observations', 'observations', 'observations', 'Reciprocal track observations preserved in the reopened model'],
    ['maxRemapError', 'remap_max_px', 'pixel', 'Largest linked-observation round-trip error in the original image coordinates'],
  ] },
  'photo.match_features': { nested: true, path: 'points_ref', fields: [
    ['inliers', 'inliers', 'matches', 'Tie-point rows checked against the homography'],
    ['symmetricResidualP95', 'residual_px.p95', 'pixel', '95th percentile of the larger forward or backward transfer error per checked row'],
  ] },
  'network.build': { suffix: '/graph.gpkg', path: 'manifest_path', fields: [
    ['nodes', 'counts.nodes', 'nodes', 'Graph nodes reopened from GeoPackage'],
    ['arcs', 'counts.arcs', 'arcs', 'Directed arcs reopened from GeoPackage'],
    ...analytical['network.build'],
  ] },
  'network.route': { path: 'route_ref', fields: [
    ['totalCost', 'total_cost', 'unit', 'Cost of traversed directed arcs'],
    ['arcs', 'arcs.length', 'arcs', 'Traversed directed arcs'],
  ] },
  'network.access': { path: 'access_ref', fields: [
    ['nodes', 'nodes.length', 'nodes', 'Returned reachable nodes'],
    ['arcIntervals', 'edge_intervals', 'intervals', 'Reachable directed arc intervals across thresholds'],
  ] },
  'spatial.interpolate': { path: 'prediction', fields: [
    ['validCells', 'validCells', 'cells', 'Predicted cells reopened from GeoTIFF'],
    ['nodataCells', 'totalCells-validCells', 'cells', 'NoData cells reopened from GeoTIFF'],
  ] },
  'spatial.weights.inspect': { fields: [
    ['observations', 'weights.effective_n', 'observations', 'Observations in the weights graph'],
    ['edges', 'weights.directed_edges', 'edges', 'Directed weights entries'],
  ] },
  'spatial.pattern.analyze': { fields: [
    ['observations', 'weights.effective_n', 'observations', 'Observations in the weights graph'],
    ['edges', 'weights.directed_edges', 'edges', 'Directed weights entries'],
    ...analytical['spatial.pattern.analyze'].slice(1),
  ] },
  'cube.aggregate_rasters': { path: 'cube', fields: [
    ['bins', 'summary.bins', 'bins', 'Reopened time bins'],
    ['validObservations', 'summary.n_valid', 'samples', 'Eligible cell observations'],
    ['unsupportedCells', 'summary.unsupported_cells', 'cells', 'Values below minimum support'],
  ] },
  'raster.change_detect': { path: 'deltaRaster', fields: [
    ['validPixels', 'counts.valid', 'pixels', 'Finite NDVI differences'],
    ['minimumDelta', 'minimum', '1', 'Smallest stored NDVI difference'],
    ['maximumDelta', 'maximum', '1', 'Largest stored NDVI difference'],
  ] },
  'raster.detect_template': { path: 'detectionsTable', fields: [
    ['detections', 'detectionCount', 'boxes', 'Verified template boxes'],
  ] },
  'raster.registration.evaluate': { path: 'diagnostic_ref', fields: [
    ['acceptedWindows', 'accepted_windows', 'windows', 'Accepted correlation windows'],
  ] },
  'raster.segment_regions': { path: 'segmentRaster', fields: [
    ['objects', 'objectCount', 'objects', 'Distinct labels in the segment raster'],
    ['assignedPixels', 'assignedPixels', 'pixels', 'Pixels with positive labels'],
    ['largestObject', 'largestObjectPixels', 'pixels', 'Largest segment by pixel count'],
  ] },
  'raster.texture.glcm_contrast': { path: 'textureRaster', fields: [
    ['validPixels', 'counts.valid', 'pixels', 'Finite GLCM contrast values'],
    ['nonzeroPixels', 'nonzeroPixels', 'pixels', 'Pixels with positive contrast'],
    ['maximumContrast', 'contrastRange.1', '1', 'Largest stored GLCM contrast'],
  ] },
  'raster.spectral_index': { path: 'indexRaster', fields: [
    ['validPixels', 'counts.valid', 'pixels', 'Finite index values'],
    ['outsideNominal', 'counts.outsideNominal', 'pixels', 'Stored index values outside [-1, 1]'],
  ] },
  'raster.time_series.summarize': { path: 'slopeRaster', fields: [
    ['fitPixels', 'fitPixels', 'pixels', 'Finite annual NDVI slopes'],
    ['insufficientPixels', 'insufficientPixels', 'pixels', 'Missing annual NDVI slopes'],
  ] },
} satisfies Readonly<Record<NativeTool, ProducerReceipt>>

function pathValue(raw: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>(field, raw)
}

function readbackDigest(value: unknown, indented = false) {
  return createHash('sha256').update(indented ? JSON.stringify(value, null, 2) + '\n' : JSON.stringify(value)).digest('hex')
}

function relativeFile(path: unknown): path is string {
  return typeof path === 'string' && !!path && !/[\\:\x00-\x1f\x7f]/u.test(path)
    && path.split('/').every(part => part && part !== '.' && part !== '..')
}

function publishedFile(value: unknown) {
  const path = field(value, 'path'), sha256 = field(value, 'sha256'), sizeBytes = field(value, 'sizeBytes')
  if (!relativeFile(path) || typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0
    || typeof sha256 !== 'string' || !digest(sha256)) return
  return { path, sha256, sizeBytes }
}

function producerTool(raw: Fields): unknown {
  if (typeof raw.tool === 'string') return raw.tool
  if (raw.operation === 'distance_3d' && typeof raw.output_artifact_ref === 'string') return 'three_d.analyze'
  if (raw.operation === 'format' && typeof raw.coordinate_context_ref === 'string') return 'three_d.convert'
  if (raw.ok === true && typeof raw.artifact_ref === 'string' && digest(raw.sourceSha256)
    && typeof raw.coordinateErrorM === 'number') return 'three_d.convert_surface'
  if (raw.schema_id === 'gis-harness/obj-triangle-cleanup@1.0') return 'mesh.clean_triangles'
  return field(raw.receipt, 'tool')
}

function invocation(raw: Fields, tool: string, expected: unknown) {
  const owner = gisCapability(tool)?.id
  if (!owner || (expected && (field(expected, 'tool') !== tool || field(expected, 'plugin') !== owner))) return false
  const session = raw.sessionId ?? raw.session_id ?? field(raw.receipt, 'session_id')
  const call = raw.callId ?? raw.call_id ?? field(raw.receipt, 'call_id')
  if (typeof session !== 'string' || !session || typeof call !== 'string' || !call) return false
  if (expected && (field(expected, 'sessionId') !== session || field(expected, 'callId') !== call)) return false
  for (const row of [raw, raw.receipt, raw.provenance]) {
    for (const [key, value] of [['tool', tool], ['plugin', owner], ['callId', call], ['call_id', call],
      ['sessionId', session], ['session_id', session]] as const) {
      const actual = field(row, key)
      if (actual !== undefined && actual !== value) return false
    }
  }
  return true
}

/**
 * Find the workspace file that carries measurements omitted from a native summary.
 * @param raw - Native result after a successful tool call.
 * @param expected - Invocation identity supplied by the Host.
 * @returns A session-relative file and byte bound, if the result needs a separate readback.
 */
export function nativeReceiptReadbackFile(raw: Fields, expected: unknown): { path: string; maxBytes: number } | undefined {
  const tool = producerTool(raw)
  if (tool === 'mesh.clean_triangles' && field(expected, 'tool') === tool) {
    const path = raw.receiptRef
    const mesh = publishedFile(pathValue(raw, 'evidence.output'))
    // The receipt is bounded metadata beside the published mesh.
    if (mesh && relativeFile(path) && raw.meshRef === mesh.path
      && path === mesh.path.replace(/\/mesh\.obj$/u, '/receipt.json') && path !== mesh.path) {
      return { path, maxBytes: 1024 * 1024 }
    }
  }
  if (typeof tool !== 'string' || !invocation(raw, tool, expected)) return
  if (tool === 'network.build' && Array.isArray(raw.artifacts)) {
    const artifacts: readonly unknown[] = raw.artifacts
    const entry = artifacts.find(item => field(item, 'path') === raw.manifest_path)
    const file = publishedFile({ path: raw.manifest_path, sha256: field(entry, 'sha256'), sizeBytes: field(entry, 'bytes') })
    if (file && file.sha256 === pathValue(raw, 'graph.manifest_sha256')) return { path: file.path, maxBytes: file.sizeBytes }
  }
  if (tool === 'network.access' && Array.isArray(raw.verifiedFacts) &&
    raw.verifiedFacts.some(item => field(item, 'name') === 'arcIntervals')) {
    const file = publishedFile(raw.output)
    if (file && file.path === raw.access_ref) return { path: file.path, maxBytes: file.sizeBytes }
  }
}

function supplementalReadback(raw: Fields, tool: string, expected: unknown, readback: Uint8Array | undefined) {
  if (readback === undefined || (tool !== 'network.build' && tool !== 'network.access' && tool !== 'mesh.clean_triangles')) return
  const file = nativeReceiptReadbackFile(raw, expected)
  if (!file || readback.byteLength > file.maxBytes) return
  if (tool !== 'mesh.clean_triangles') {
    const sha256 = tool === 'network.build' ? pathValue(raw, 'graph.manifest_sha256') : pathValue(raw, 'output.sha256')
    if (readback.byteLength !== file.maxBytes || createHash('sha256').update(readback).digest('hex') !== sha256) return
  }
  let value: unknown
  try { value = JSON.parse(Buffer.from(readback).toString('utf8')) }
  catch (_invalidJson) { return }
  if (tool === 'mesh.clean_triangles') {
    if (field(value, 'schema_id') !== 'gis-harness/obj-triangle-cleanup-receipt@1.0'
      || field(value, 'receiptVersion') !== 'gis.receipt.v2'
      || field(value, 'pluginVersion') !== auditedProducer(tool)?.version
      || pathValue(value, 'execution.state') !== 'completed' || pathValue(value, 'execution.exitCode') !== 0
      || !isDeepStrictEqual(field(value, 'output'), pathValue(raw, 'evidence.output'))
      || !isDeepStrictEqual(field(value, 'verifiedFacts'), pathValue(raw, 'evidence.verifiedFacts'))) return
    const callId = field(value, 'callId'), sessionId = field(value, 'sessionId')
    const identity = { ...raw, callId, sessionId, tool: field(value, 'tool'), plugin: field(value, 'plugin') }
    if (producerTool(identity) === tool && invocation(identity, tool, expected)) return identity
    return
  }
  if (tool === 'network.build') {
    if (field(value, 'graph_id') !== pathValue(raw, 'graph.graph_id')
      || pathValue(value, 'files.graph.path') !== 'graph.gpkg'
      || pathValue(value, 'files.graph.sha256') !== pathValue(raw, 'output.sha256')
      || pathValue(value, 'files.graph.bytes') !== pathValue(raw, 'output.sizeBytes')
      || pathValue(value, 'counts.weak_components') !== pathValue(raw, 'qc.weak_components')
      || pathValue(value, 'counts.strong_components') !== pathValue(raw, 'qc.strong_components')) return
    return { ...raw, counts: field(value, 'counts') }
  }
  if (field(value, 'session_id') !== raw.session_id || field(value, 'call_id') !== raw.call_id
    || field(value, 'schema_id') !== raw.schema_id || field(value, 'node_count') !== raw.node_count
    || !Array.isArray(field(value, 'edge_intervals'))) return
  return { ...raw, edge_intervals: field(value, 'edge_intervals') }
}

function metrics(tool: string, raw: Fields, source: string, name: string): unknown {
  if (tool === 'three_d.analyze') return field(source === 'distance_m' ? raw.result : raw.displacement, source)
  if (tool === 'three_d.scene.compose') return field(raw.counts, name)
  if (tool === 'network.route' && source === 'arcs.length') return raw.arc_count
  if (tool === 'network.access' && source === 'nodes.length') return raw.node_count
  if (tool === 'network.access' && source === 'edge_intervals' && Array.isArray(raw.edge_intervals)) {
    const arcs = raw.edge_intervals.map(value => field(value, 'arcs'))
    if (arcs.every(Array.isArray)) return arcs.reduce((sum, rows) => sum + rows.length, 0)
  }
  if (source === 'totalCells-validCells') {
    return typeof raw.totalCells === 'number' && typeof raw.validCells === 'number' ? raw.totalCells - raw.validCells : undefined
  }
  return pathValue(raw, source)
}

function checkedPublication(tool: string, raw: Fields, card: unknown, spec: ProducerReceipt) {
  const output = publishedFile(field(card, 'output'))
  const path = spec.path === undefined ? undefined : pathValue(raw, spec.path)
  if (tool === 'photo.camera.inspect') {
    const { evidence: _evidence, ...readback } = raw
    return { hash: readbackDigest(readback), artifacts: [] }
  }
  if (tool.startsWith('photo.')) {
    const files = field(card, 'artifacts')
    if (!Array.isArray(files) || !files.length || typeof path !== 'string') return
    const artifacts = files.flatMap((item) => {
      const file = publishedFile(item)
      return file ? [file] : []
    })
    if (artifacts.length !== files.length || new Set(artifacts.map(file => file.path)).size !== artifacts.length
      || !artifacts.every(file => tool === 'photo.prepare_mvs' ? file.path.startsWith(path + '/') : file.path === path)) return
    const { evidence: _evidence, ...readback } = raw
    return { hash: readbackDigest([readback, files], true), artifacts }
  }
  if (tool === 'spatial.weights.inspect' || tool === 'spatial.pattern.analyze') {
    if (typeof raw.readbackSha256 !== 'string' || !digest(raw.readbackSha256)
      || (raw.output !== undefined && (output?.path !== raw.receipt_path || output?.sha256 !== raw.readbackSha256
        || raw.receipt_sha256 !== raw.readbackSha256))) return
    if (raw.output === undefined) {
      const { source, weights, analysis, backend } = raw
      if (tool !== 'spatial.weights.inspect' || raw.receipt_path !== null || raw.receipt_sha256 !== null
        || raw.readbackSha256 !== readbackDigest({ source, weights, analysis, backend })) return
    }
    return { hash: raw.readbackSha256, artifacts: output ? [output] : [] }
  }
  if (!output || (spec.path !== undefined && typeof path !== 'string')) return
  const expectedPath = typeof path === 'string'
    ? tool === 'network.build' ? path.replace(/\/manifest\.json$/u, '/graph.gpkg') : path + (spec.suffix ?? '')
    : output.path
  if (output.path !== expectedPath) return
  const declaredHash = tool === 'three_d.convert' ? raw.model_revision : tool === 'three_d.convert_surface' ? raw.sha256
    : tool === 'three_d.web.prepare_viewer' ? raw.viewer_sha256 : tool === 'hydro.flood_scenario' ? pathValue(raw, 'outputs.relativeDepth.sha256') : undefined
  if (declaredHash !== undefined && declaredHash !== output.sha256) return
  if (tool === 'pointcloud.filter') {
    const { receiptVersion: _version, verifiedFacts: _facts, deliveryCard: _card, ...readback } = raw
    return { hash: readbackDigest(readback), artifacts: [output] }
  }
  return { hash: output.sha256, artifacts: [output] }
}

function acceptableResult(tool: string, raw: Fields) {
  if (raw.error !== undefined || raw.success === false || raw.ok === false
    || (raw.execution !== undefined && (field(raw.execution, 'state') !== 'completed'
      || field(raw.execution, 'error') !== undefined
      || [field(raw.execution, 'exitCode'), field(raw.execution, 'exit_code')].some(code => code !== undefined && code !== 0)))) return false
  if (tool === 'spatial.interpolate') return raw.status === 'exploratory' && digest(raw.manifestSha256)
  if (tool === 'spatial.weights.inspect' || tool === 'spatial.pattern.analyze') {
    return raw.status === 'ok' && raw.qc === 'PASS' && raw.tool_id === tool
  }
  if (raw.status !== undefined && raw.status !== 'SUCCEEDED') return false
  if (tool === 'photo.camera.inspect') {
    return raw.status === 'SUCCEEDED' && field(raw.backend, 'name') === 'ExifTool'
      && field(raw.receipt, 'pluginVersion') === '0.2.0' && digest(field(raw.backend, 'sha256'))
      && Array.isArray(raw.images) && raw.images.length > 0
      && raw.images.every(item => digest(pathValue(item, 'source.sha256')))
  }
  if (tool.startsWith('photo.')) {
    return photoResult(tool, raw, { callId: raw.call_id, sessionId: raw.session_id })
  }
  if (tool === 'three_d.analyze') return raw.ok === true && pathValue(raw, 'qc.structural') === 'PASS' && pathValue(raw, 'qc.numerical') === 'PASS'
  if (tool === 'three_d.web.prepare_viewer') return raw.ok === true && digest(raw.viewer_sha256)
  if (Object.hasOwn(geospatial, tool) && (tool.startsWith('three_d.') || tool === 'mesh.clean_triangles')) {
    return geospatialResult(tool, raw, { callId: raw.call_id, sessionId: raw.session_id })
  }
  if (tool === 'pointcloud.filter') {
    const input = pathValue(raw, 'input.pointCount'), retained = pathValue(raw, 'output.pointCount')
    return raw.qc === 'VERIFIED_READBACK' && digest(pathValue(raw, 'input.sha256')) &&
      typeof input === 'number' && typeof retained === 'number' && input - retained === raw.removed
  }
  const remote = remoteSensing[tool]
  if (remote) return raw.status === 'SUCCEEDED' && raw.schema_id === remote.schema && raw.recipe_id === remote.recipe
  if (tool === 'raster.spectral_index') return raw.status === 'SUCCEEDED'
    && raw.schema_id === 'gis-harness/spectral-index-result@1.0'
    && (raw.recipe_id === 'gdal_ndvi_v1' || raw.recipe_id === 'gdal_mcfeeters_ndwi_v1')
  if (tool === 'network.build') return raw.status === 'SUCCEEDED' && pathValue(raw, 'qc.structural') === 'PASS'
    && digest(pathValue(raw, 'graph.manifest_sha256'))
  if (tool === 'network.route' || tool === 'network.access') {
    return raw.status === 'SUCCEEDED' && raw.schema_id === `gis-harness/${tool.replace('.', '-')}-result@1.0`
  }
  if (tool === 'cube.aggregate_rasters') return raw.status === 'SUCCEEDED' && pathValue(raw, 'qc.readback') === true
  return pathValue(raw, 'qc.status') === 'PASSED' && pathValue(raw, 'qc.readbackPassed') === true
}

/**
 * Reconstruct a producer's v2 fact card from the fields carried in its published summary.
 * @param raw - Native result including its direct or nested card.
 * @param expected - Optional session, call, tool and plugin identity from the dispatcher.
 * @param readback - Bytes from the separately published file when the summary omits measurements.
 * @returns Checked inputs for card comparison, or undefined for incomplete or contradictory readback.
 */
export function producerReceiptFacts(raw: Fields, expected?: unknown, readback?: Uint8Array):
  (NonNullable<ReturnType<typeof checkedPublication>> & {
    verifiedFacts: VerifiedFact[]
    supplied: unknown
    deliveryCard: unknown
  }) | undefined {
  const tool = producerTool(raw)
  if (typeof tool !== 'string' || !Object.hasOwn(producerReceipts, tool)) return
  const spec: ProducerReceipt = producerReceipts[tool as keyof typeof producerReceipts]
  const producer = auditedProducer(tool)
  if (producer?.receiptVersion !== 2 || !producer.version || raw.composite !== undefined
    || raw.workbench !== undefined || !acceptableResult(tool, raw)) return
  const versions = [raw.pluginVersion, raw.plugin_version, field(raw.receipt, 'pluginVersion')]
  if ((!spec.nested && (raw.pluginVersion !== producer.version || raw.plugin !== producer.id
    || (tool !== 'pointcloud.filter' && raw.success !== true)))
    || versions.some(version => version !== undefined && version !== producer.version)) return
  // Early mesh summaries had no invocation IDs. They can describe a file but cannot bind a workflow call.
  const supplement = supplementalReadback(raw, tool, expected, readback)
  if (readback !== undefined && ['mesh.clean_triangles', 'network.build', 'network.access'].includes(tool) && !supplement) return
  if (!(tool === 'mesh.clean_triangles' && expected === undefined && raw.callId === undefined && raw.call_id === undefined)
    && !invocation(supplement ?? raw, tool, expected)) return
  if (!supplement && (tool === 'network.build' || (tool === 'network.access' && Array.isArray(raw.verifiedFacts)
    && raw.verifiedFacts.some(item => field(item, 'name') === 'arcIntervals')))) return
  const card = spec.nested ? raw.evidence : raw
  if (field(card, 'receiptVersion') !== 'gis.receipt.v2'
    || (spec.nested && raw.receiptVersion !== undefined) || (!spec.nested && raw.evidence !== undefined)) return
  const publication = checkedPublication(tool, raw, card, spec)
  if (!publication) return
  if (tool === 'network.build' && readback !== undefined && typeof raw.manifest_path === 'string'
    && typeof pathValue(raw, 'graph.manifest_sha256') === 'string') {
    const artifact = publishedFile({
      path: raw.manifest_path, sha256: pathValue(raw, 'graph.manifest_sha256'), sizeBytes: readback.byteLength,
    })
    if (!artifact) return
    publication.artifacts.push(artifact)
  }
  const verifiedFacts: VerifiedFact[] = []
  for (const [name, sourceField, measure, definition] of spec.fields) {
    const value = metrics(tool, supplement ?? raw, sourceField, name)
    if (tool === 'terrain.derive' && value === null && sourceField.startsWith('domain.') && name.endsWith('Degrees')) {
      if (pathValue(raw, 'domain.validCells') !== 0) return
      continue
    }
    if (tool === 'network.access' && name === 'arcIntervals' && value === undefined
      && Array.isArray(raw.verifiedFacts) && raw.verifiedFacts.length === 1 && raw.edge_intervals === undefined) continue
    const unit = measure === 'unit' ? raw.unit : measure
    if (typeof unit !== 'string' || !unit || (measure === 'unit' && unit !== 'm' && unit !== 's')) return
    if (name === 'complete' || name === 'boundaryTruncated') {
      if (typeof value !== 'boolean') return
    } else if (typeof value !== 'number' || !Number.isFinite(value)
      || (!['verticalDeltaM', 'moranI', 'minimumDelta', 'maximumDelta'].includes(name) && value < 0)
      || (!['m', 'm2', 's', '1', 'degree', 'pixel'].includes(unit) && !Number.isSafeInteger(value))) return
    verifiedFacts.push({ name, value, unit, definition, sourceField, formulaVersion: '1', readbackHash: publication.hash })
  }
  return { ...publication, verifiedFacts, supplied: field(card, 'verifiedFacts'), deliveryCard: field(card, 'deliveryCard') }
}

/**
 * Recompute a Host plugin lifecycle receipt. Release signature and revocation checks remain with its service.
 * @param raw - Plugin lifecycle evidence returned by the Host service.
 * @returns Facts for a supported lifecycle step after its recorded fields agree.
 */
export function pluginLifecycleFacts(raw: Fields): VerifiedFact[] | undefined {
  const { plugin, pluginVersion, operation, success, readback } = raw
  if (plugin !== 'gis-agent-plugin-creation' || pluginVersion !== '0.1.0' || typeof success !== 'boolean'
    || typeof operation !== 'string' || field(readback, 'accepted') !== success || raw.tool !== undefined) return
  switch (operation) {
    case 'scaffold': if (!success || !digest(field(readback, 'pluginDigest'))) return; break
    case 'trial': if (!digest(field(readback, 'pluginDigest')) || !digest(field(readback, 'trialDigest'))) return; break
    case 'audit': if (!digest(field(readback, 'pluginDigest')) || !digest(field(readback, 'auditDigest'))) return; break
    case 'sign':
    case 'verify': if (!success || typeof field(readback, 'signature') !== 'string' || !field(readback, 'checkpoint')) return; break
    case 'revoke': if (!success || !field(readback, 'target') || !field(readback, 'checkpoint')) return; break
    default: return
  }
  const body = JSON.stringify([{ plugin, pluginVersion, operation, success }, readback], (_key, item: unknown) =>
    item !== null && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item)
  return [{ name: 'operationAccepted', value: success, unit: '1', definition: 'Host accepted the plugin ' + operation,
    sourceField: 'readback.accepted', formulaVersion: '1', readbackHash: createHash('sha256').update(body).digest('hex') }]
}
