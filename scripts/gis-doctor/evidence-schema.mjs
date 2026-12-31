/** Verification evidence for one environment and commit. Doctor readiness has its own schema. */
import { DOCTOR_REPORT_LIMIT_BYTES } from './matrix.mjs'

/** Schema version of the verification evidence manifest. */
export const EVIDENCE_SCHEMA_VERSION = 1

/** Environments in which a verification check can run. */
export const EVIDENCE_TIERS = Object.freeze(['Cloud OS Runner', 'Virtualized', 'Physical Hardware'])

/** Outcomes recorded for individual checks. */
export const EVIDENCE_STATUSES = Object.freeze(['PASS', 'FAIL', 'LIMITED', 'PENDING'])

const manifestFields = ['schemaVersion', 'tier', 'os', 'arch', 'engine', 'commit', 'checks', 'missingReason', 'artifactDigest']
const checkFields = ['id', 'status', 'label', 'reason']
const sha256 = /^(?:sha256:)?[0-9a-f]{64}$/u

/** @param {object} report - Projected Doctor readiness, including Broker health.
 * @returns {string} Doctor JSON evidence, including its newline within the 64 KiB limit.
 */
export function serializeDoctorReport(report) {
  const json = JSON.stringify(report) + '\n'
  if (Buffer.byteLength(json, 'utf8') > DOCTOR_REPORT_LIMIT_BYTES) {
    throw new Error('Doctor readiness exceeds the 64 KiB report limit.')
  }
  return json
}

const text = value => typeof value === 'string' && value.trim().length > 0
const nullableText = value => value === null || text(value)

function hasFields(value, allowed, required = allowed) {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return (prototype === Object.prototype || prototype === null)
    && Reflect.ownKeys(value).every(key => allowed.includes(key) && Object.getOwnPropertyDescriptor(value, key).enumerable)
    && required.every(key => Object.hasOwn(value, key))
}

/**
 * Validate a complete v1 manifest. A null engine records no engine, a null missingReason records no gap,
 * and a null artifactDigest records no artifact. A present digest is SHA-256 in lowercase hex, optionally prefixed with `sha256:`.
 * @param {unknown} value - The decoded JSON value.
 * @returns {boolean} Whether the manifest has all required fields, valid check outcomes and unique check IDs.
 */
export function validateEvidenceManifest(value) {
  if (!hasFields(value, manifestFields) || value.schemaVersion !== EVIDENCE_SCHEMA_VERSION
    || !EVIDENCE_TIERS.includes(value.tier) || !text(value.os) || !text(value.arch) || !text(value.commit)
    || !nullableText(value.engine) || !nullableText(value.missingReason)
    || !(value.artifactDigest === null || (typeof value.artifactDigest === 'string' && sha256.test(value.artifactDigest)))
    || !Array.isArray(value.checks)) return false

  const checkIds = new Set()
  for (const check of value.checks) {
    if (!hasFields(check, checkFields, ['id', 'status']) || !text(check.id) || checkIds.has(check.id)
      || !EVIDENCE_STATUSES.includes(check.status)
      || (Object.hasOwn(check, 'label') && !text(check.label))
      || (Object.hasOwn(check, 'reason') && !text(check.reason))) return false
    checkIds.add(check.id)
  }
  return true
}

/**
 * Build a v1 manifest with independent check records.
 * @param {object} fields - The manifest fields. The schema version defaults to v1.
 * @returns {object} A validated manifest suitable for JSON serialization.
 * @throws {TypeError} The fields do not form a complete v1 manifest.
 */
export function createEvidenceManifest(fields) {
  const manifest = { schemaVersion: EVIDENCE_SCHEMA_VERSION, ...fields }
  if (!validateEvidenceManifest(manifest)) throw new TypeError('Invalid GIS verification evidence manifest')
  return { ...manifest, checks: manifest.checks.map(check => ({ ...check })) }
}
