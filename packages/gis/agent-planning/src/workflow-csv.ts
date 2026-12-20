/** Parse batch records with workflow-specific diagnostic locations. */
import { CsvTableError, csvTableRecords } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { failWorkflow } from './workflow-ports.ts'
import type { WorkflowNodeV2 } from './workflow-schema.ts'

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
