/** Portable workflow parameters for receipt storage and research delivery. */
import type { z } from 'zod'
import { CsvTableError, csvTableRecords } from './csv-table.ts'

type JsonValue = z.output<ReturnType<typeof z.json>>

const confidential = /(?:password|passwd|secret|credential|token|api[_-]?key|private[_-]?key|authorization|cookie)/iu
const assignment = new RegExp(confidential.source + String.raw`["']?\s*[:=]`, 'iu')
const privateText = /(?:^|[\s:=,"'])(?:\/|[a-z]:[\\/]|\\\\|~\/|\.\.[\\/]|bearer\s|sk-|ghp_)|:\/\/|-----BEGIN .*PRIVATE KEY/iu
const redacted = '[redacted]'

/** Identify workflow fields and table columns that can hold credentials.
 * @param key - Field or column name.
 * @returns Whether the value must be kept out of public workflow metadata.
 */
export function isSensitiveWorkflowKey(key: string): boolean {
  return confidential.test(key)
}

/** Mask credential values in a table sample's composite key dimensions.
 * @param fields - Scalar dimensions from a workflow sample key.
 * @returns Dimensions retaining their field names and public values.
 */
export function redactWorkflowDimensions<T>(fields: Record<string, T>): Record<string, T | string> {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, isSensitiveWorkflowKey(key) ? redacted : value]))
}

/** Mask credential dimensions in a serialized composite key for public reports.
 * @param itemKey - Canonical JSON object key, scalar step key, or positional key.
 * @returns The public key. Empty and positional keys keep their original encoding.
 */
export function redactWorkflowItemKey(itemKey: string): string {
  if (!itemKey.trimStart().startsWith('{')) return itemKey
  let parsed: unknown
  try {
    parsed = JSON.parse(itemKey)
  } catch (error) {
    if (error instanceof SyntaxError) return redacted
    throw error
  }
  const fields = record(parsed)
  return Object.keys(fields).some(isSensitiveWorkflowKey) ? JSON.stringify(redactWorkflowDimensions(fields)) : itemKey
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function sensitiveSlot(value: unknown): boolean {
  const { sourceColumn, field } = record(value)
  const column = sourceColumn ?? field
  return typeof column === 'string' && isSensitiveWorkflowKey(column)
}

/** Mask receipt bindings that use credential columns, including renamed bindings with slot metadata.
 * @param bindings - Resolved input values. Individual values can declare their source column.
 * @param slots - Optional source column descriptors keyed by input slot.
 * @returns Portable input bindings.
 */
export function redactWorkflowInputBindings(bindings: Record<string, unknown>, slots?: unknown): Record<string, JsonValue> {
  const sources = { ...record(slots), ...record(bindings.slots) }
  return redactWorkflowFields(Object.fromEntries(Object.entries(bindings).map(([key, binding]) =>
    [key, sensitiveSlot(sources[key]) || sensitiveSlot(binding) ? redacted : binding])))
}

function portableText(value: string): string {
  return privateText.test(value) || assignment.test(value) ? redacted : value
}

/** Mask paths and credentials in free-form measurement labels before logging or export.
 * @param value - Original checkpoint text.
 * @returns The original label or a single redaction marker.
 */
export function redactWorkflowText(value: string): string {
  const scan = value.replace(/[\p{Cc}\p{White_Space}()[\]{}<>]/gu, ' ')
    .replace(/^[ ]*[=+@-]+[ ]*/u, '')
  // Relative dot paths and file paths also appear in otherwise ordinary labels.
  if (/(?:^|[\s:="',])[.][\\/]|[\/\\][^\/\\\s]+\.[\p{L}\p{N}]{1,16}(?:$|[\s"',])/u.test(scan)) return redacted
  return portableText(scan) === redacted ? redacted : value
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
          retained.push({ index, confidential: isSensitiveWorkflowKey(name) })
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

function portableField(key: string, value: unknown, slots: unknown): JsonValue {
  if (isSensitiveWorkflowKey(key)) return redacted
  if (key === 'csv' && typeof value === 'string') return portableCsv(value)
  if (key === 'itemKey' && typeof value === 'string') return portableText(redactWorkflowItemKey(value))
  if ((key === 'inputBindings' || (key === 'inputs' && slots !== undefined)) &&
    value !== null && typeof value === 'object' && !Array.isArray(value)) return redactWorkflowInputBindings(record(value), slots)
  return portableValue(value)
}

/** Remove private paths and mask credential fields, inline CSV columns and annotated input bindings in workflow JSON.
 * @param fields - JSON object containing workflow parameters or receipt metadata.
 * @returns Portable JSON. Unparseable inline CSV is replaced in full.
 */
export function redactWorkflowFields(fields: object): Record<string, JsonValue> {
  const entries: [string, unknown][] = Object.entries(fields)
  const { slots } = record(fields)
  return Object.fromEntries(entries.filter(([key]) => !privateText.test(key))
    .map(([key, value]) => [key, portableField(key, value, slots)]))
}
