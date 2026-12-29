/** Operator-facing workflow diagnostics with coordinates independent of input values. */
import type { z } from 'zod'
import { WorkflowValidationError } from './workflow-schema.ts'

/** A source name, one-based CSV coordinates, or a declared workflow identifier. */
export type WorkflowDiagnosticLocation = {
  file?: string
  row?: number
  column?: number
  field?: string
  nodeId?: string
  key?: 'keyFields'
  edgeId?: string
  port?: string
}

/** Safe readback for a refused operation. Raw values and causes stay with the original failure. */
export type WorkflowDiagnosticReport = {
  code: string
  summary: string
  remediation: string
  location: WorkflowDiagnosticLocation
  conflict?: WorkflowDiagnosticLocation
  issues?: WorkflowSchemaIssue[]
}

/** A schema field or document-level validation hint. */
type WorkflowSchemaIssue = { field?: string; hint: string }

type Fields = { readonly [key: string]: true | Fields | [Fields | true] }

const budget = {
  maxNodes: true, maxFanOutItems: true, maxWallClockSec: true, maxCpuThreads: true, maxRamMiB: true, allowGpu: true,
} satisfies Fields
const schemaFields: Record<'v2' | 'v1' | 'request', Fields> = {
  v2: {
    schemaVersion: true, workflowId: true, name: true, revision: true, assetSnapshotDigest: true, budget,
    nodes: [{
      nodeId: true, kind: true, toolName: true, declaredCrs: true, declaredUnit: true, enabled: true, ui: { x: true, y: true },
      extensionBinding: { extension_id: true, kind: true, snapshot_id: true, manifest_sha256: true, image_profile: true },
      params: { strategy: true, strategyVersion: true, valueField: true,
        skipPolicy: { skipBusinessErrors: [true], allowAllSkipped: true } },
    }],
    edges: [{ edgeId: true, fromNodeId: true, fromPort: true, toNodeId: true, toPort: true }],
  },
  v1: {
    version: true, source: { sessionId: true, eventCount: true, sha256: true, verified: true },
    binding: { type: true, placeholder: true, original: true },
    steps: [{ callId: true, tool: true, parameters: true, expect: true }],
  },
  request: {
    workflow: true, runId: true, nodeId: true, expectedRevision: true, expectedLeaseGeneration: true,
    graphDigest: true, paramsDigest: true, assetSnapshotDigest: true, budgetDigest: true, action: true, rationale: true,
    options: { workflowId: true, name: true, assetSnapshotDigest: true, declarations: true, budget },
    offset: true, limit: true, scope: true,
  },
}

function schemaField(fields: Fields, path: readonly PropertyKey[]): string | undefined {
  const segments: (string | number)[] = []
  let cursor: Fields | [Fields | true] | true = fields
  for (const segment of path) {
    if (cursor === true) break
    if (Array.isArray(cursor)) {
      if (typeof segment !== 'number' || !Number.isSafeInteger(segment) || segment < 0) break
      cursor = cursor[0]
    } else {
      if (typeof segment !== 'string' || !Object.hasOwn(cursor, segment)) break
      const field: true | Fields | [Fields | true] | undefined = cursor[segment]
      if (field === undefined) break
      cursor = field
    }
    segments.push(segment)
  }
  return segments.length ? segments.join('.') : undefined
}

function schemaHint(issue: z.core.$ZodIssue, schema: keyof typeof schemaFields): string {
  switch (issue.code) {
    case 'unrecognized_keys': return 'Remove fields that are outside the schema at this location.'
    case 'invalid_type':
      return issue.path.length === 0 && schema !== 'request'
        ? `Supply a JSON object for the ${schema === 'v1' ? 'workflow.v1' : 'gis-workflow.v2'} document.`
        : 'Supply a value of the required type.'
    case 'custom':
      if (schema === 'v1' && issue.path.length === 0) {
        return 'Give every step a unique callId and include the $sample placeholder in at least one step’s parameters.'
      }
      return 'Check the constraints for this field or document.'
    default: return 'Supply a value that satisfies the schema at this location.'
  }
}

/**
 * Project parser failures to allowlisted field coordinates and static recovery hints.
 * @param issues - Parser issues, which can include authored keys and messages.
 * @param schema - Document or request format that owns the field coordinates.
 * @returns A refusal with all projected issues and the first locatable field for existing callers.
 */
export function reportWorkflowSchemaValidation(issues: readonly z.core.$ZodIssue[],
  schema: keyof typeof schemaFields): WorkflowDiagnosticReport {
  const safeIssues = issues.map((issue) => {
    const field = schemaField(schemaFields[schema], issue.path)
    return { ...(field && { field }), hint: schemaHint(issue, schema) }
  })
  const field = safeIssues.find(issue => issue.field)?.field
  const report = workflowDiagnosticReport(schema === 'request' ? 'INVALID_WORKFLOW_REQUEST' : 'INVALID_WORKFLOW',
    field ? { field } : {})
  return { ...report, ...(!field && safeIssues[0] && { remediation: safeIssues[0].hint }), issues: safeIssues }
}

/** A malformed workflow document whose message and report contain only safe coordinates and hints. */
export class WorkflowSchemaValidationError extends WorkflowValidationError {
  /**
   * @param issues - Parser issues.
   * @param schema - Format of the rejected document.
   */
  constructor(issues: readonly z.core.$ZodIssue[], schema: 'v1' | 'v2') {
    const report = reportWorkflowSchemaValidation(issues, schema)
    super({ code: 'INVALID_WORKFLOW', ...(report.location.field && { path: report.location.field }) })
    this.report = report
  }

  /** Sanitized validation details for the caller. */
  readonly report: WorkflowDiagnosticReport
}

const instructions = new Map<string, readonly [string, string]>([
  ['INCOMPLETE_WORKSPACE_SCAN', ['The workspace scan is incomplete.', 'Read all remaining pages. If the scan hit a limit, narrow the folder or list the files explicitly in the CSV.']],
  ['MISSING_WORKSPACE_FILE', ['A file listed in the CSV is missing from the workspace scan.', 'Check the workspace-relative path at the indicated row and column, or add the file and scan again.']],
  ['UNTRUSTED_BATCH_CONTENT', ['The CSV draft includes file digest claims.', 'Remove the content field. Prepare the workflow to measure the files before approval.']],
  ['DUPLICATE_BATCH_KEY', ['Two rows in the same source have the same key after normalization.', 'Check both rows and give each sample a unique combination of key fields, or remove the duplicate row.']],
  ['UNMATCHED_BATCH_KEY', ['A sample has no matching key in another source.', 'Use the same key fields and values in every source, with one row per sample.']],
  ['INVALID_BATCH_CSV', ['The CSV table could not be read.', 'Check for a header with unique names, matching column counts and correctly quoted fields.']],
  ['MISSING_BATCH_FIELD', ['A required column or cell is missing.', 'Add the declared column to the header and fill it in for each row.']],
  ['INVALID_BATCH_FIELD', ['A batch value does not match its declaration.', 'Check the declared column type, required values and workspace-relative paths.']],
  ['INVALID_BATCH', ['The batch manifest does not match the expected format.', 'Put params.batch on the collection input node. Set keyFields to a list of columns and sources to an object keyed by source name. Each source needs a column-to-type map, an input-to-column map and inline CSV text or object rows. Set outputs to a map from output slots to path templates.']],
  ['TYPE_MISMATCH', ['The declared types do not match.', 'Use the same types for key columns across sources and check that connected workflow ports accept the same data type.']],
  ['INVALID_OUTPUT_TEMPLATE', ['An output template could not be resolved.', 'Use a declared column for each placeholder and qualify ambiguous column names with their source.']],
  ['INVALID_OUTPUT_PATH', ['A rendered output path is invalid.', 'Use a workspace-relative output path and check the characters contributed by each placeholder.']],
  ['OUTPUT_PATH_CONFLICT', ['Two samples would write to the same output path.', 'Add key fields to the output template so each sample writes to a distinct path.']],
  ['INVALID_WORKFLOW', ['The workflow does not match the expected format.', 'Check the indicated field against the workflow schema, then validate the draft again.']],
  ['INVALID_WORKFLOW_REQUEST', ['The workflow request does not match the expected format.', 'Check the required request fields and their types, then submit it again.']],
  ['APPROVAL_DIGEST_MISMATCH', ['The current workflow or files differ from the reviewed version.', 'Check the current files and settings, then prepare the workflow and obtain fresh approval.']],
  ['ASSET_SNAPSHOT_DRIFT', ['The available assets differ from the reviewed snapshot.', 'Check the current asset selection, prepare the workflow again and obtain fresh approval.']],
  ['BUDGET_EXCEEDED', ['The workflow exceeds an allowed limit.', 'Reduce the amount of work or ask the operator to review the applicable limit.']],
  ['STALE_REVISION_OR_LEASE', ['The run changed while this request was being reviewed.', 'Reload the run and review its current revision before trying again.']],
  ['APPROVAL_REQUIRED', ['The workflow is awaiting approval.', 'Review the prepared workflow and approve it before starting the run.']],
])

/**
 * Pair a refusal code with recovery instructions and safe locations.
 * @param code - Stable refusal category.
 * @param location - Coordinates from validated identifiers, schema fields or CSV positions.
 * @param conflict - Second location involved in a collision.
 * @returns Static guidance and structured coordinates without raw values.
 */
export function workflowDiagnosticReport(code: string, location: WorkflowDiagnosticLocation = {},
  conflict?: WorkflowDiagnosticLocation): WorkflowDiagnosticReport {
  const sourceBindingMissing = code === 'MISSING_REQUIRED_INPUT' && location.field === 'params.batch'
    && location.file !== undefined && location.port !== undefined
  const [summary, remediation] = sourceBindingMissing
    ? ['A batch input port has no column declared as path or resource.',
      'Check the source inputs mapping and declare the mapped column in columns. Use path for workspace-relative files or resource for resource identifiers.']
    : instructions.get(code) ??
      ['The workflow operation could not continue.', 'Review the current workflow and run status before trying again.']
  return { code, summary, remediation, location, ...(conflict && { conflict }) }
}

/** A CSV draft refusal that leaves the workflow and approval state untouched. */
export class WorkflowCsvDraftError extends Error {
  /** @param report - Safe refusal details for the caller. */
  constructor(readonly report: WorkflowDiagnosticReport) {
    super(report.summary)
    this.name = 'WorkflowCsvDraftError'
  }
}

/** @param value - Candidate workflow identifier. @returns The identifier when it can be used as a coordinate. */
export function workflowDiagnosticIdentifier(value: string | undefined): string | undefined {
  return value && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/u.test(value) ? value : undefined
}

/**
 * Keep only schema-defined fields when reporting a validator path.
 * @param path - Validator path that can contain authored record keys.
 * @returns The recognized workflow schema prefix.
 */
export function workflowDiagnosticField(path: string | undefined): string | undefined {
  if (!path) return
  return (
    /^(?:nodes|edges)(?:\.\d+)?(?:\.(?:nodeId|edgeId|kind|toolName|extensionBinding|params|fromNodeId|toNodeId|fromPort|toPort))?(?=\.|$)/u
      .exec(path)
    ?? /^params(?:\.(?:batch(?:\.content)?|algorithmId|dataType|selector|source|sourcePath|targetGeneration))?(?=\.|$)/u.exec(path)
    ?? /^budget(?:\.(?:maxNodes|maxFanOutItems|maxWallClockSec|maxCpuThreads|maxRamMiB|allowGpu))?(?=\.|$)/u.exec(path)
    ?? /^(?:schemaVersion|workflowId|name|revision|assetSnapshotDigest|workflow|runId)(?=\.|$)/u.exec(path)
    ?? /^(?:expectedRevision|expectedLeaseGeneration|extensionBinding|toolName)(?=\.|$)/u.exec(path)
  )?.[0]
}

type CsvLocator = (source: string, row?: number, field?: string) => WorkflowDiagnosticLocation

/**
 * Map validation failures to workflow and CSV coordinates without exposing input values.
 * @param error - Private workflow compiler or input measurement failure.
 * @param locateCsv - Maps approved CSV fields and projected record numbers back to the original table.
 * @returns Safe guidance for the compiler failure, including both locations for collisions.
 */
export function reportWorkflowValidation(error: WorkflowValidationError, locateCsv?: CsvLocator): WorkflowDiagnosticReport {
  if (error instanceof WorkflowSchemaValidationError) return error.report
  const { code, source, row, path, conflict } = error.diagnostic
  const nodeId = workflowDiagnosticIdentifier(error.diagnostic.nodeId)
  const edgeId = workflowDiagnosticIdentifier(error.diagnostic.edgeId)
  const port = workflowDiagnosticIdentifier(error.diagnostic.port)
  const field = code === 'INVALID_OUTPUT_PATH' || code === 'INVALID_OUTPUT_TEMPLATE' || code === 'OUTPUT_PATH_CONFLICT'
    ? 'outputs' : workflowDiagnosticField(path)
  const key: WorkflowDiagnosticLocation['key'] = code === 'DUPLICATE_BATCH_KEY' || code === 'UNMATCHED_BATCH_KEY' ? 'keyFields' : undefined
  const locate = (file: string | undefined, line: number | undefined, columnField?: string): WorkflowDiagnosticLocation => {
    if (file && locateCsv) return locateCsv(file, line, columnField)
    const name = workflowDiagnosticIdentifier(file)
    return { ...(name && { file: name }), ...(line !== undefined && { row: line }) }
  }
  const columnField = code === 'MISSING_BATCH_FIELD' || code === 'INVALID_BATCH_FIELD' || code === 'TYPE_MISMATCH' ? path : undefined
  const location: WorkflowDiagnosticLocation = { ...(nodeId && { nodeId }), ...(edgeId && { edgeId }), ...(port && { port }),
    ...(field && { field }), ...(key && { key }), ...locate(source, row, columnField) }
  if (code === 'INVALID_BATCH_FIELD' && path === 'params.batch.content'
    && error.cause instanceof Error && 'code' in error.cause && error.cause.code === 'ENOENT') {
    return { ...workflowDiagnosticReport('MISSING_WORKSPACE_FILE', location), code,
      summary: 'A workflow input file could not be found.',
      remediation: 'Check the input paths in the batch manifest and restore the missing file or correct its workspace-relative path.' }
  }
  const otherNode = workflowDiagnosticIdentifier(conflict?.nodeId)
  const other: WorkflowDiagnosticLocation | undefined = conflict && {
    ...locate(conflict.source, conflict.row),
    ...(otherNode && { nodeId: otherNode }),
    ...(key && { key }),
  }
  return workflowDiagnosticReport(code, location, other)
}
