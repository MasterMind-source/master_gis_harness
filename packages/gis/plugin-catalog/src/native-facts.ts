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
const sources: Record<string, Measurement[]> = {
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
 * Bind a native result to its workbench dispatch. Existing composite receipts retain their own formulas.
 * @param native - Rendered native fields without the workbench additions.
 * @param identity - Host tool, session and call identifiers.
 * @returns Bound facts for supported operations, absent for other variants or incomplete results.
 */
export function nativeFacts(native: Fields, identity: unknown): VerifiedFact[] | undefined {
  const tool = field(identity, 'tool')
  if (typeof tool !== 'string' || !Object.hasOwn(sources, tool) || native.composite !== undefined
    || native.error !== undefined || native.success === false || native.receiptVersion !== undefined) return
  const fields = sources[tool]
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
  if (Object.hasOwn(geospatial, tool)) {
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
