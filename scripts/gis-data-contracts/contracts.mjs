/** Versioned cross-plugin handoff records and semantic validation. */

import { execFileSync } from 'node:child_process'
import { z } from 'zod'
import schema from './handoff.schema.json' with { type: 'json' }

const shapes = new Map(schema.oneOf.map(shape => [shape.properties.contract.const, z.fromJSONSchema(shape)]))

const positive = value => Number.isFinite(value) && value > 0
const nonempty = value => typeof value === 'string' && value.trim().length > 0
const tuple = (value, size) => Array.isArray(value) && value.length === size && value.every(Number.isFinite)
const close = (a, b) => Math.abs(a - b) <= 1e-9
const crs = value => typeof value === 'string' && /^EPSG:[1-9][0-9]*$/u.test(value)
function projectedMetreCrs(value) {
  if (!crs(value)) return false
  try {
    const definition = JSON.parse(execFileSync('projinfo', ['-q', '-o', 'PROJJSON', value], {
      encoding: 'utf8', env: { ...process.env, PROJ_NETWORK: 'OFF' },
      stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
    }))
    return definition.type === 'ProjectedCRS' &&
      definition.coordinate_system?.axis?.length === 2 &&
      definition.coordinate_system.axis.every(axis => axis.unit === 'metre')
  } catch (_unavailableDefinition) {
    return false
  }
}

function positiveCovariance(matrix, size) {
  if (!Array.isArray(matrix) || matrix.length !== size || size > 256 ||
    !matrix.every(row => tuple(row, size))) return false
  const lower = Array.from({ length: size }, () => new Float64Array(size))
  for (let row = 0; row < size; row++) {
    for (let col = 0; col <= row; col++) {
      let pivot = matrix[row][col]
      if (!close(pivot, matrix[col][row])) return false
      for (let k = 0; k < col; k++) pivot -= lower[row][k] * lower[col][k]
      if (row === col && !positive(pivot)) return false
      lower[row][col] = row === col ? Math.sqrt(pivot) : pivot / lower[col][col]
    }
  }
  return true
}

function calendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

function require(condition, reason) {
  if (!condition) throw new Error(reason)
}

const validators = {
  D06(data) {
    require(projectedMetreCrs(data.horizontalCrs) && nonempty(data.verticalDatum), 'POINT_CLOUD_REFERENCE_REQUIRED')
    require(data.horizontalUnit === 'm' && data.verticalUnit === 'm', 'POINT_CLOUD_UNIT_MISMATCH')
    require(Number.isSafeInteger(data.pointCount) && data.pointCount > 0, 'POINT_COUNT_INVALID')
    require(tuple(data.bounds, 6) && data.bounds.slice(0, 3).every((min, i) => min <= data.bounds[i + 3]), 'POINT_CLOUD_BOUNDS_INVALID')
    require(Array.isArray(data.classes) && data.classes.length > 0 && new Set(data.classes).size === data.classes.length
      && data.classes.every(code => Number.isInteger(code) && code >= 0 && code <= 255), 'LAS_CLASSIFICATION_INVALID')
  },
  D04(data) {
    require(projectedMetreCrs(data.crs) && data.coordinateUnit === 'm' && data.graphModel === 'DIRECTED_MULTIGRAPH_ARCS', 'NETWORK_REFERENCE_INVALID')
    require(data.snapToleranceM === 0, 'NETWORK_NOT_PRENODED')
    require((data.metric === 'length' && data.unit === 'm') || (data.metric === 'time' && data.unit === 's'), 'IMPEDANCE_UNIT_MISMATCH')
    require(Array.isArray(data.nodes) && data.nodes.length > 0 && data.nodes.every(nonempty)
      && new Set(data.nodes).size === data.nodes.length, 'NETWORK_NODES_INVALID')
    const neighbors = new Map(data.nodes.map(id => [id, []]))
    require(Array.isArray(data.arcs) && data.arcs.every(arc => arc && neighbors.has(arc.from)
      && neighbors.has(arc.to) && positive(arc.cost)), 'NETWORK_ARC_INVALID')
    require(neighbors.has(data.origin) && neighbors.has(data.destination), 'NETWORK_SNAP_UNRESOLVED')
    for (const { from, to } of data.arcs) neighbors.get(from).push(to)
    const seen = new Set([data.origin])
    for (const node of seen) for (const successor of neighbors.get(node)) seen.add(successor)
    require(seen.has(data.destination), 'UNREACHABLE')
  },
  D02(data) {
    require(data.frame === 'COLMAP_WORLD_TO_CAMERA' || data.frame === 'GEOREFERENCED', 'PHOTO_REFERENCE_REQUIRED')
    require(data.pixelUnit === 'px' && positive(data.fx) && positive(data.fy) && tuple(data.principalPoint, 2), 'CAMERA_INTRINSICS_INVALID')
    const counts = new Map([['PINHOLE', 0], ['SIMPLE_RADIAL', 1], ['RADIAL', 2], ['OPENCV', 4]])
    require(counts.has(data.distortionModel) && tuple(data.distortion, counts.get(data.distortionModel)), 'CAMERA_DISTORTION_INVALID')
    require(data.frame !== 'GEOREFERENCED' || (crs(data.crs) && positive(data.scaleMPerUnit)
      && Number.isSafeInteger(data.gcpCount) && data.gcpCount >= 3), 'PHOTO_GEOREFERENCE_UNVERIFIED')
    require(data.frame !== 'COLMAP_WORLD_TO_CAMERA' || (data.crs === null && data.scaleMPerUnit === null), 'PHOTO_SCALE_UNVERIFIED')
    require(data.accuracy === 'UNVERIFIED', 'PHOTO_ACCURACY_UNVERIFIED')
  },
  'D01-OBSERVATION'(data) {
    require(data.complete ? data.totalEpochs === data.epochsScanned : data.totalEpochs === null,
      'GNSS_OBSERVATION_SCOPE_INVALID')
  },
  D01(data) {
    require(data.timeSystem === 'GPST' || data.timeSystem === 'UTC', 'GNSS_TIME_SYSTEM_INVALID')
    require(data.timeSystem !== 'UTC' || (calendarDate(data.leapSecondTableDate) && Number.isInteger(data.gpstMinusUtcS)
      && data.gpstMinusUtcS >= 0 && data.gpstMinusUtcS <= 60), 'GNSS_LEAP_SECOND_METADATA_REQUIRED')
    require(/^(?:ITRF\d{4}|WGS84|UNVERIFIED)$/u.test(data.frame) && tuple(data.positionM, 3), 'GNSS_FRAME_INVALID')
    require(['SINGLE', 'FLOAT', 'FIXED'].includes(data.quality), 'GNSS_QUALITY_INVALID')
    require(nonempty(data.ephemerisSha256) && /^[0-9a-f]{64}$/u.test(data.ephemerisSha256), 'GNSS_EPHEMERIS_REQUIRED')
    require(data.quality === 'SINGLE' || nonempty(data.baseStation), 'GNSS_BASE_STATION_REQUIRED')
  },
  D03(data) {
    require(data.unit === 'm' && nonempty(data.verticalDatum), 'SURVEY_REFERENCE_REQUIRED')
    require(Number.isSafeInteger(data.observations) && Number.isSafeInteger(data.unknowns) && data.unknowns > 0
      && data.dof === data.observations - data.unknowns && data.dof > 0, 'SURVEY_REDUNDANCY_REQUIRED')
    require(data.rank === data.unknowns, 'SURVEY_RANK_DEFICIENT')
    const weights = Object.hasOwn(data, 'inverseVarianceWeights')
    const covariance = Object.hasOwn(data, 'covarianceM2')
    require(weights !== covariance, 'SURVEY_WEIGHT_OR_COVARIANCE_REQUIRED')
    require(weights
      ? Array.isArray(data.inverseVarianceWeights) && data.inverseVarianceWeights.length === data.observations
        && data.inverseVarianceWeights.every(positive)
      : positiveCovariance(data.covarianceM2, data.observations), 'SURVEY_WEIGHT_INVALID')
    require(Number.isFinite(data.chiSquare) && data.chiSquare >= 0 && Number.isFinite(data.closureM), 'SURVEY_DIAGNOSTICS_INVALID')
  },
  D07(data) {
    require(projectedMetreCrs(data.crs) && data.distanceUnit === 'm' && data.projected === true, 'PROJECTED_METRIC_REQUIRED')
    require(Number.isSafeInteger(data.sampleCount) && Number.isSafeInteger(data.parameterCount)
      && data.sampleCount > data.parameterCount && data.parameterCount > 0, 'STAT_SAMPLE_INSUFFICIENT')
    require(data.designRank === data.parameterCount, 'STAT_COLLINEARITY')
    require(data.weights === 'ROW_STANDARDIZED' || data.weights === 'SYMMETRIC', 'STAT_WEIGHTS_INVALID')
    const matrix = data.matrix
    require(Array.isArray(matrix) && matrix.length === data.sampleCount
      && matrix.every((row, i) => tuple(row, matrix.length) && row[i] === 0 && row.every(value => value >= 0)), 'STAT_MATRIX_INVALID')
    require(data.weights === 'SYMMETRIC'
      ? matrix.every((row, i) => row.every((value, j) => close(value, matrix[j][i])))
      : matrix.every(row => close(row.reduce((sum, value) => sum + value, 0), 1)), 'STAT_WEIGHTS_INVARIANT')
    require(data.claim === 'NON_CAUSAL' && nonempty(data.uncertainty), 'STAT_UNCERTAINTY_REQUIRED')
  },
}

/**
 * Validate a version 1 handoff record before accepting responsibility for a downstream operation.
 * @param {Record<string, unknown>} data JSON record from the preceding producer.
 * @returns {void} Throws on a malformed or scientifically underspecified record.
 */
export function validateHandoff(data) {
  require(data && data.schemaVersion === 1 && Object.hasOwn(validators, data.contract), 'HANDOFF_SCHEMA_UNSUPPORTED')
  validators[data.contract](data)
  require(shapes.get(data.contract).safeParse(data).success, 'HANDOFF_FIELDS_INVALID')
}
