/** Project approved CSV columns into batch drafts and serialize spreadsheet-safe tables. */
import { CsvTableError, csvTableRecords } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import type { WorkflowBatchManifest } from './workflow-batch.ts'
import {
  WorkflowCsvDraftError, workflowDiagnosticIdentifier, workflowDiagnosticReport, type WorkflowDiagnosticLocation,
} from './workflow-diagnostics.ts'
import { failWorkflow } from './workflow-ports.ts'
import type { WorkflowNodeV2 } from './workflow-schema.ts'

type CsvSource = Extract<WorkflowBatchManifest['sources'][string], { csv: string }>
type ProjectedCsvSource = Omit<CsvSource, 'csv'> & { rows: Record<string, string>[] }

/** Approved batch declarations with a CSV table for each source. */
export type WorkflowCsvDraft = Pick<WorkflowBatchManifest, 'keyFields' | 'outputs'> & {
  sources: Record<string, CsvSource>
  content?: never
}

/** Host-owned listing accumulated from the first page through the supplied continuation state. */
export type WorkflowCsvScan = {
  readonly entries: readonly { readonly path: string; readonly type: 'file' | 'directory' }[]
  /** Only an explicit false establishes a complete scan. */
  readonly truncated?: boolean
} & ({ readonly nextCursor: string | null; readonly nextOffset?: number | null }
  | { readonly nextCursor?: string | null; readonly nextOffset: number | null })

/** A projected table and a mapping from manifest record numbers to original CSV positions. */
export type ProjectedWorkflowCsvDraft = {
  manifest: {
    keyFields: string[]
    sources: Record<string, ProjectedCsvSource>
    outputs?: Record<string, string>
  }
  /** @param source - Declared source name. @param row - Manifest record number.
   * @param field - Approved column name. @returns Original CSV coordinates.
   */
  locate(this: void, source: string, row?: number, field?: string): WorkflowDiagnosticLocation
}

/**
 * Project CSV tables into a batch draft without accepting caller-supplied digests.
 * @param nodeId - Collection input receiving the projected batch.
 * @param draft - Approved columns, slot mappings, key fields and optional output templates.
 * @param scan - Complete authorized listing for workspace auto-pairing. Omit for an explicit CSV file list.
 * @returns A detached manifest for compileDraft and original CSV positions for compiler diagnostics.
 * Throws WorkflowCsvDraftError on invalid CSV, digest claims or incomplete workspace pairing.
 */
export function projectWorkflowCsvDraft(nodeId: string, draft: WorkflowCsvDraft, scan?: WorkflowCsvScan): ProjectedWorkflowCsvDraft {
  function refuse(code: string, location: WorkflowDiagnosticLocation = {}): never {
    throw new WorkflowCsvDraftError(workflowDiagnosticReport(code, { nodeId, ...location }))
  }
  if (Object.hasOwn(draft, 'content')) refuse('UNTRUSTED_BATCH_CONTENT', { field: 'params.batch.content' })
  if (scan) {
    const { truncated, nextCursor, nextOffset } = scan
    if (truncated !== false || (nextCursor !== null && nextOffset !== null) || nextCursor != null || nextOffset != null) {
      refuse('INCOMPLETE_WORKSPACE_SCAN')
    }
  }
  const available = scan && new Set(scan.entries.filter(entry =>
    entry.type === 'file' || /\.zarr$/iu.test(entry.path)).map(entry => entry.path))
  const positions = new Map<string, { rows: number[]; columns: Map<string, number> }>()
  const sources = Object.fromEntries(Object.entries(draft.sources).map(([source, table]): [string, ProjectedCsvSource] => {
    const file = workflowDiagnosticIdentifier(source)
    const location = file === undefined ? {} : { file }
    if (Object.hasOwn(table, 'content')) refuse('UNTRUSTED_BATCH_CONTENT', { ...location, field: 'params.batch.content' })
    const columns = { ...table.columns }
    const inputs = { ...table.inputs }
    const fields = Object.keys(columns)
    const pathFields = [...new Set(Object.values(inputs))].filter(field => columns[field] === 'path')
    const rows: Record<string, string>[] = []
    const rowNumbers: number[] = []
    const columnNumbers = new Map<string, number>()
    try {
      const records = csvTableRecords(table.csv)
      const first = records.next()
      if (first.done) refuse('INVALID_BATCH_CSV', { ...location, row: 1, field: 'csv.header' })
      const header = first.value
      const indices = new Map(header.cells.map((name, index) => [name.trim(), index]))
      const selection = fields.map((field) => {
        const index = indices.get(field)
        if (index === undefined) refuse('MISSING_BATCH_FIELD', { ...location, row: header.row, field })
        columnNumbers.set(field, index + 1)
        return [field, index] as const
      })
      for (const { row, cells } of records) {
        const values = Object.fromEntries(selection.map(([field, index]) => {
          const cell = cells[index]
          if (cell === undefined) refuse('MISSING_BATCH_FIELD', { ...location, row, field })
          return [field, cell.replace(/\r\n?/gu, '\n')]
        }))
        if (available) for (const field of pathFields) {
          const path = values[field]?.trim()
          const column = columnNumbers.get(field)
          if (path && !available.has(path)) {
            refuse('MISSING_WORKSPACE_FILE', { ...location, row, field, ...(column !== undefined && { column }) })
          }
        }
        rows.push(values)
        rowNumbers.push(row)
      }
    } catch (error) {
      if (error instanceof CsvTableError) refuse('INVALID_BATCH_CSV', { ...location, row: error.row, field: error.path })
      throw error
    }
    positions.set(source, { rows: rowNumbers, columns: columnNumbers })
    return [source, { columns, inputs, rows }]
  }))
  const manifest = { keyFields: [...draft.keyFields], sources, ...(draft.outputs && { outputs: { ...draft.outputs } }) }
  return { manifest, locate(source, row, field) {
    const file = workflowDiagnosticIdentifier(source)
    const table = positions.get(source)
    const line = row === undefined ? undefined : (table?.rows[row - 1] ?? row)
    const column = field === undefined ? undefined : table?.columns.get(field)
    return { ...(file && { file }), ...(line !== undefined && { row: line }),
      ...(field !== undefined && column !== undefined && { column, field }) }
  } }
}

/**
 * Encode a spreadsheet export while protecting cells from formula evaluation.
 * @param rows - Header and data cells in export order.
 * @returns Quoted CSV with CRLF records and formula-like cells prefixed with a literal apostrophe.
 * Use manifest rows as workflow inputs to preserve the original values.
 */
export function exportWorkflowCsv(rows: readonly (readonly (string | number)[])[]): string {
  return rows.map(row => row.map((value) => {
    const cell = String(value)
    const literal = /^[\s\p{White_Space}]*[=+@-]|\p{Cc}/u.test(cell) ? "'" + cell : cell
    return '"' + literal.replaceAll('"', '""') + '"'
  }).join(',') + '\r\n').join('')
}

/**
 * @param node - Collection input.
 * @param source - Manifest table name.
 * @param csv - Header and records with optional BOM and doubled quote escapes.
 * @returns Rows keyed by unique headers, with cell line endings normalized to LF. Invalid records abort compilation.
 */
export function *csvRows(node: WorkflowNodeV2, source: string, csv: string) {
  let headers: string[] | undefined
  try {
    for (const { row, cells } of csvTableRecords(csv)) {
      if (!headers) headers = cells.map(name => name.trim())
      else yield { row, values: Object.fromEntries(headers.map((name, i) => [name, cells[i]?.replace(/\r\n?/gu, '\n')])) }
    }
  } catch (error) {
    if (error instanceof CsvTableError) failWorkflow(node, 'INVALID_BATCH_CSV', { source, row: error.row, path: error.path })
    throw error
  }
}
