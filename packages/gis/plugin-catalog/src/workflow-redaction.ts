/** Portable workflow parameters for receipt storage and research delivery. */
import type { z } from 'zod'
import { CsvTableError, csvTableRecords } from './csv-table.ts'

type JsonValue = z.output<ReturnType<typeof z.json>>

const confidential = /(?:password|passwd|secret|credential|token|api[_-]?key|private[_-]?key|authorization|cookie)/iu
const privateText = /(?:^|[\s=,"'])(?:\/|[a-z]:[\\/]|\\\\|~\/|\.\.[\\/]|bearer\s|sk-|ghp_)|:\/\/|-----BEGIN .*PRIVATE KEY/iu
const redacted = '[redacted]'

function portableText(value: string): string {
  return privateText.test(value) ? redacted : value
}

function portableCsv(csv: string): string {
  const rows: string[] = []
  const retained: { index: number; confidential: boolean }[] = []
  let changed = false
  try {
    for (const { cells } of csvTableRecords(csv)) {
      let row
      if (rows.length === 0) {
        row = cells.filter((cell, index) => {
          const name = cell.trim()
          if (privateText.test(name)) return false
          retained.push({ index, confidential: confidential.test(name) })
          return true
        })
        if (row.length === 0) return redacted
        changed = row.length !== cells.length
      } else {
        row = retained.map(({ index, confidential: secret }) => {
          const cell = cells[index] ?? ''
          const value = secret ? redacted : portableText(cell)
          changed ||= value !== cell
          return value
        })
      }
      rows.push(row.map(cell => '"' + cell.replaceAll('"', '""') + '"').join(','))
    }
  } catch (error) {
    if (error instanceof CsvTableError) return redacted
    throw error
  }
  return changed ? rows.join('\r\n') + '\r\n' : csv
}

function portableValue(value: unknown): JsonValue {
  if (typeof value === 'string') return portableText(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.map(portableValue)
  if (value && typeof value === 'object') return redactWorkflowFields(value)
  return null
}

/** Remove private paths and redact credential fields in workflow JSON, including columns in inline CSV tables.
 * @param fields - JSON object containing workflow parameters or receipt metadata.
 * @returns Portable JSON. Unparseable inline CSV is replaced in full.
 */
export function redactWorkflowFields(fields: object): Record<string, JsonValue> {
  const entries: [string, unknown][] = Object.entries(fields)
  return Object.fromEntries(entries.filter(([key]) => !privateText.test(key))
    .map(([key, value]) => [
      key, confidential.test(key) ? redacted : key === 'csv' && typeof value === 'string' ? portableCsv(value) : portableValue(value),
    ]))
}
