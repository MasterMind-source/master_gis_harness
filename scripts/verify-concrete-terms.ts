/** Reject one ambiguous origin label from maintained tracked files. */

import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { historicalSchemaRegion } from './historical-schema-region.ts'

const root = resolve(import.meta.dirname, '..')
const blockedTerm = 'prove' + 'nance'
const excludedPrefixes = ['vendor/', '.agents/notes/archived/'] as const

/** One blocked term occurrence in a tracked path or text line. */
export interface ConcreteTermViolation {
  /** Repository-relative tracked path. */
  file: string
  /** One-based source line, or null when the path contains the term. */
  line: number | null
}

function isExcluded(file: string): boolean {
  return excludedPrefixes.some(prefix => file.startsWith(prefix))
    // Release snapshots retain the identifiers present in their pinned source;
    // historical-format pairing records key sections by those identifiers' headings.
    || /^docs\/persistence-changes\/releases\/dsh-v\d+\.\d+\.\d+-(?:alpha|rc)\.\d+\.schema\.json$/u.test(file)
    || /^docs\/persistence-changes\/historical-formats\/v(?:0|[1-9]\d*)\.(?:schema\.json|i18n\.yaml)$/u.test(file)
}

// These published GIS plugin names, query IDs and receipt fields are read by existing installations.
const gisIdentity = new RegExp(
  String.raw`\bgis[-/]${blockedTerm}-evidence\b|\bgis\.${blockedTerm}\.query\b`, 'gu',
)
const receiptOwners = new Set([
  'delivery-export', 'ext-gdal-ogr', 'hydro-watershed', 'pointcloud-io', 'pointcloud-processing', 'temporal-query',
])
const receiptField = new RegExp(
  String.raw`\b${blockedTerm}(?=:|\.(?:json|callId|sessionId|backend|version|binarySha256|parameters_hash|session_id|call_id)\b|['"])`, 'gu')
const evidenceQueryType = new RegExp(String.raw`(?:"dataType"|\bdataType): ['"]${blockedTerm}-(?:query-kind|revision|page)['"]`, 'gu')
const datasetDownloadOwners = new Set([
  'packages/preset/gis-workbench-policy/src/index.ts',
  'packages/preset/gis-workbench-policy/src/public-dataset-download.ts',
  'packages/preset/gis-workbench-policy/tests/public-dataset-download.test.mjs',
  'packages/preset/gis-workbench-policy/tests/public-dataset-tool.test.mjs',
])
const datasetDownloadIdentity = new RegExp(
  [
    String.raw`\b${blockedTerm}Path\b|\bdatasetP${blockedTerm.slice(1)}\b`,
    String.raw`^\s*${blockedTerm}(?=: (?:typeof\b|\{|datasetP${blockedTerm.slice(1)}\b))`,
    String.raw`^\s*(?:authorization: 'allowed-once', )?untrusted: true, ${blockedTerm}(?=:)`,
    String.raw`(?<=\bmetadata\.|\bschema\.properties\.)${blockedTerm}\b`,
    String.raw`^\s*(?:required: \[)?(?:'\w+', )*'untrusted', '${blockedTerm}'(?=,|\])`,
    String.raw`(?<=\bschema\.required\.includes\(')${blockedTerm}(?='\))`,
    String.raw`\.(?:${blockedTerm}|${blockedTerm.toUpperCase()})\.json\b|\\\.${blockedTerm}\\\.json\$`,
    String.raw`\bgis-harness/public-dataset-${blockedTerm}@1\.0\b`,
  ].join('|'), 'gu',
)

function containsBlockedTerm(file: string, value: string): boolean {
  value = value.replace(gisIdentity, '')
  if (/^docs\/module-graph(?:\.zh)?\.md$/u.test(file)) value = value.replaceAll('pkg_gis_' + blockedTerm + '_evidence', '')
  if (/^docs\/event-producer-consumer(?:\.zh)?\.md$/u.test(file)) value = value.replaceAll('`' + blockedTerm + '-evidence`', '')
  if (file === 'packages/gis/hydro-watershed/src/schema.ts') value = value.replaceAll('entries.' + blockedTerm, '')
  // Receipt verification reads the original wire fields and reproduces the delivery manifest bytes.
  if (file === 'packages/gis/plugin-catalog/src/facts.ts') {
    value = value.replace(`, ${blockedTerm}: artifact }`, '').replace(`${blockedTerm}: { independentQc:`, '')
  }
  if (file === 'packages/gis/plugin-catalog/src/native-facts.ts') value = value.replace(`raw.${blockedTerm}]`, '')
  // Workflow links use the same published query types in the manifest and the generated table.
  if (file === `packages/gis/${blockedTerm}-evidence/package.json`
    || file === 'packages/gis/agent-planning/src/workflow-contracts.generated.ts') value = value.replace(evidenceQueryType, '')
  // Candidate manifests retain the receipt field in the signed file tree and audit fixtures.
  if (file === 'packages/gis/agent-plugin-creation/src/lifecycle.ts') {
    value = value.replace(`${blockedTerm}: { receipt: 'gis.receipt.v2'`, '')
  }
  if (file === 'packages/gis/agent-plugin-creation/tests/lifecycle.test.mjs') {
    value = value.replace(`manifest.${blockedTerm}.receipt`, '')
      .replace(`'sandbox', '${blockedTerm}', 'resourceBudget'`, '')
  }
  // The discovery test opens the checked-in package directory by its on-disk name.
  if (file === 'packages/gis/agent-tool-discovery/tests/v8-mature-contracts.test.mjs') {
    value = value.replace(`'${blockedTerm}-evidence'`, '')
  }
  // The producer fixtures use the basin artifact key and point-cloud receipt fields.
  if (file === `packages/gis/${blockedTerm}-evidence/tests/v8-producer-facts.test.mjs`) {
    value = value.replace(`'qc', '${blockedTerm}']`, '').replace(`${blockedTerm}: { session_id:`, '')
  }
  if (file === 'packages/preset/gis-workbench-policy/tests/v63-receipts.json') {
    value = value.replace(`"${blockedTerm}": {`, '').replace(`"path": "basin/${blockedTerm}.json"`, '')
  }
  // Preserve the dataset result key, schema ID, sidecar suffix, and exported notice name.
  if (datasetDownloadOwners.has(file)) value = value.replace(datasetDownloadIdentity, '')
  const owner = /^packages\/gis\/([^/]+)\//u.exec(file)?.[1]
  if (owner && receiptOwners.has(owner)) value = value.replace(receiptField, '')
  if (owner === 'hydro-watershed') value = value.replaceAll('hydro-watershed-' + blockedTerm, '')
  if (owner === blockedTerm + '-evidence') {
    value = value.replaceAll('GIS_' + blockedTerm.toUpperCase() + '_HOST', '')
      .replaceAll('GIS_' + blockedTerm.toUpperCase() + '_EVIDENCE', '')
      .replaceAll(blockedTerm + '-native-package.json', '')
      .replaceAll(blockedTerm + '-native-', '')
      .replaceAll(blockedTerm + '-development-04-semantic', '')
  }
  if (file === 'packages/gis/data-workspace/test-isolated.py') value = value.replaceAll('dataP' + blockedTerm.slice(1), '')
  if (owner === 'data-preview') value = value.replaceAll('gis-' + blockedTerm + '-drawer', '')

  return value.normalize('NFKC').toLowerCase().includes(blockedTerm)
}

/**
 * Find the blocked term in one maintained tracked file.
 * @param file - repository-relative tracked path.
 * @param source - text contents or symlink target.
 * @returns violations outside vendored sources, frozen Agent Notes, historical schemas and their checked generated regions.
 */
export function findConcreteTermViolations(file: string, source: string): ConcreteTermViolation[] {
  if (isExcluded(file)) return []
  const violations: ConcreteTermViolation[] = []
  if (containsBlockedTerm(file, file)) violations.push({ file, line: null })
  const lines = source.split(/\r?\n/u)
  const schemaRegion = historicalSchemaRegion(file, source)
  for (const [index, line] of lines.entries()) {
    if (schemaRegion !== undefined && index >= schemaRegion[0] && index < schemaRegion[1]) continue
    if (containsBlockedTerm(file, line)) violations.push({ file, line: index + 1 })
  }
  return violations
}

function trackedFiles(repoRoot: string): string[] {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    .split('\0')
    .filter(file => file !== '')
  if (!files.includes('AGENTS.md')
    || !files.some(file => file.startsWith('packages/'))
    || !files.some(file => file.startsWith('docs/'))
    || !files.some(file => file.startsWith('vendor/'))
    || !files.some(file => file.startsWith('.agents/notes/archived/'))) {
    throw new Error('verify-concrete-terms: tracked-file discovery omitted a required repository area')
  }
  return files
}

/**
 * Read one tracked file without following a symlink to its target.
 * @param repoRoot - Repository root containing the tracked path.
 * @param file - Repository-relative tracked path.
 * @returns File text, the symlink target, or undefined when the path is absent or not a file.
 */
export function readTrackedSource(repoRoot: string, file: string): string | undefined {
  const path = resolve(repoRoot, file)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat === undefined) return undefined
  if (stat.isSymbolicLink()) return readlinkSync(path)
  return stat.isFile() ? readFileSync(path, 'utf8') : undefined
}

function scanRepository(repoRoot: string): ConcreteTermViolation[] {
  const violations: ConcreteTermViolation[] = []
  for (const file of trackedFiles(repoRoot)) {
    const source = readTrackedSource(repoRoot, file)
    if (source === undefined) continue
    violations.push(...findConcreteTermViolations(file, source))
  }
  return violations
}

const invokedPath = process.argv[1]
const isMain = invokedPath !== undefined && import.meta.url === pathToFileURL(resolve(invokedPath)).href
if (isMain) {
  const violations = scanRepository(root)
  if (violations.length === 0) {
    console.log(`verify-concrete-terms: maintained tracked files contain no ${blockedTerm}.`)
  } else {
    console.error(`verify-concrete-terms: ${blockedTerm} is forbidden; name the exact source, field, identity, or evidence:`)
    for (const violation of violations) {
      console.error(violation.line === null
        ? `  ${violation.file} (path)`
        : `  ${violation.file}:${String(violation.line)}`)
    }
    process.exitCode = 1
  }
}
