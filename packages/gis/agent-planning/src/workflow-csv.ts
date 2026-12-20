/** Strict comma-delimited records with physical line numbers for batch diagnostics. */
import { failWorkflow } from './workflow-ports.ts'
import type { WorkflowNodeV2 } from './workflow-schema.ts'

function *records(node: WorkflowNodeV2, source: string, csv: string) {
  let line = 1
  let row = line
  let cells: string[] = []
  let value = ''
  let quoted = false
  let closed = false
  function invalid(): never {
    failWorkflow(node, 'INVALID_BATCH_CSV', { source, row, path: 'csv' })
  }
  for (let i = csv.startsWith('\uFEFF') ? 1 : 0; i < csv.length; i++) {
    const c = csv.charAt(i)
    if (c === '"') {
      if (quoted && csv[i + 1] === '"') {
        value += '"'
        i++
      } else if (quoted) {
        quoted = false
        closed = true
      } else if (value || closed) invalid()
      else quoted = true
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && csv[i + 1] === '\n') i++
      line++
      if (quoted) {
        value += '\n'
        continue
      }
      yield { row, cells: [...cells, value] }
      row = line
      cells = []
      value = ''
      closed = false
    } else if (c === ',' && !quoted) {
      cells.push(value)
      value = ''
      closed = false
    } else if (closed) invalid()
    else value += c
  }
  if (quoted) invalid()
  if (cells.length || value || closed) yield { row, cells: [...cells, value] }
}

/**
 * @param node - Collection input.
 * @param source - Manifest table name.
 * @param csv - Header and records with optional BOM and doubled quote escapes.
 * @returns Rows keyed by unique headers. Invalid quoting or row width aborts compilation.
 */
export function *csvRows(node: WorkflowNodeV2, source: string, csv: string) {
  let headers: string[] | undefined
  for (const { row, cells } of records(node, source, csv)) {
    if (!headers) {
      headers = cells.map(name => name.trim())
      if (headers.includes('') || new Set(headers).size !== headers.length) {
        failWorkflow(node, 'INVALID_BATCH_CSV', { source, row, path: 'csv.header' })
      }
    } else {
      if (headers.length !== cells.length) failWorkflow(node, 'INVALID_BATCH_CSV', { source, row, path: 'csv' })
      yield { row, values: Object.fromEntries(headers.map((name, i) => [name, cells[i]])) }
    }
  }
}
