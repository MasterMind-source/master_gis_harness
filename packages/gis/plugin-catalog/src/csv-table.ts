/** Comma-delimited workflow tables with physical line numbers. */

/** Invalid quoting, header or row width in a workflow table. */
export class CsvTableError extends Error {
  /**
   * @param row - Physical line where the invalid record starts.
   * @param path - Invalid header or record.
   */
  constructor(readonly row: number, readonly path: 'csv' | 'csv.header') {
    super('Invalid workflow CSV table')
  }
}

function *records(csv: string) {
  let line = 1
  let row = line
  let cells: string[] = []
  let value = ''
  let quoted = false
  let closed = false
  function invalid(): never {
    throw new CsvTableError(row, 'csv')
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
      const newline = c === '\r' && csv[i + 1] === '\n' ? c + csv.charAt(++i) : c
      line++
      if (quoted) {
        value += newline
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

/** Read comma-delimited records, including an optional BOM and doubled quote escapes.
 * @param csv - Header followed by records.
 * @returns Records with original cell text. Throws CsvTableError for invalid quoting, headers or row width.
 */
export function *csvTableRecords(csv: string): Generator<{ row: number; cells: string[] }> {
  let width: number | undefined
  for (const record of records(csv)) {
    const { row, cells } = record
    if (width === undefined) {
      const names = cells.map(cell => cell.trim())
      if (names.includes('') || new Set(names).size !== names.length) throw new CsvTableError(row, 'csv.header')
      width = cells.length
    } else if (cells.length !== width) {
      throw new CsvTableError(row, 'csv')
    }
    yield record
  }
}
