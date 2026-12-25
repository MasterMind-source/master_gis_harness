/** Display table values from draft declarations alongside locations supplied by the Host. */
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { WorkflowDraft } from '@deepseek-ai/dsh-schedule/workflow-types'
import { z } from 'zod'
import type { WorkflowDiagnosticLocation, WorkflowFailure } from '../../workflow-types.ts'
import css from './CsvDraftPreview.module.css'

type Translate = TranslateNS<'sidebarRightWorkflow'>
type Cell = string | number | null
type Row = { line: number; cells: Cell[]; malformed?: string }
type Column = { name: string; position?: number }

const declarations = z.object({
  keyFields: z.array(z.string()).optional(),
  sources: z.record(z.string(), z.unknown()),
})
const tableDeclaration = z.object({
  columns: z.record(z.string(), z.string()).optional(),
  inputs: z.record(z.string(), z.string()).optional(),
  csv: z.string().optional(),
  rows: z.unknown().optional(),
})
const rowDeclaration = z.record(z.string(), z.union([z.string(), z.number(), z.null()]))
const rowOptions = Array.from({ length: 50 }, (_, index) => index + 1)
/** Valid range and default for the regular rows in each CSV source. */
export const previewRowCount = z.int().min(1).max(rowOptions.length).catch(8)

// The browser reads inline draft text only. The Host owns CSV validation and file access.
function *inlineRows(csv: string): Generator<Row, void> {
  const field = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|\r|\n|$)/y
  const restOfLine = /[^\r\n]*(\r\n|\r|\n|$)/y
  field.lastIndex = csv.startsWith('\uFEFF') ? 1 : 0
  let line = 1
  while (field.lastIndex < csv.length) {
    const startLine = line
    const startIndex = field.lastIndex
    const cells: string[] = []
    for (;;) {
      const fieldStart = field.lastIndex
      const match = field.exec(csv)
      if (!match) {
        restOfLine.lastIndex = fieldStart
        const ending = restOfLine.exec(csv)?.[1]
        field.lastIndex = restOfLine.lastIndex
        yield { line: startLine, cells, malformed: csv.slice(startIndex, field.lastIndex - (ending?.length ?? 0)) }
        line++
        break
      }
      const value = match[1]?.replaceAll('""', '"') ?? match[2] ?? ''
      cells.push(value)
      line += (value.match(/\r\n|\r|\n/gu)?.length ?? 0)
      if (match[3] === ',') continue
      line++
      yield { line: startLine, cells }
      break
    }
  }
}

function preview(table: z.infer<typeof tableDeclaration>, locations: readonly WorkflowDiagnosticLocation[], previewRows: number) {
  const declared = Object.keys(table.columns ?? {})
  const rows: Row[] = []
  const flagged = new Set(locations.flatMap(({ row }) => row === undefined ? [] : [row]))
  let columns: Column[] = declared.map(name => ({ name }))
  let limited = false
  let unreadable = false
  let count = 0

  function retain(row: Row) {
    if (row.malformed !== undefined) unreadable = true
    if (count++ < previewRows || row.malformed !== undefined || flagged.has(row.line) || row.cells.some(formulaLike)) rows.push(row)
    else limited = true
  }

  if (table.csv !== undefined) {
    const records = inlineRows(table.csv)
    const header = records.next().value
    if (header && header.malformed === undefined) {
      const names = header.cells.map(cell => String(cell).trim())
      columns = [...names.map((name, index) => ({ name, position: index + 1 })),
        ...declared.filter(name => !names.includes(name)).map(name => ({ name }))]
    } else if (header) retain(header)
    else unreadable = true
    const width = header?.malformed === undefined ? header?.cells.length : undefined
    for (const row of records) {
      const ragged = width !== undefined && row.cells.length !== width
      retain(ragged && row.malformed === undefined ? { ...row, malformed: JSON.stringify(row.cells) } : row)
    }
  } else if (Array.isArray(table.rows)) {
    for (const [index, record] of table.rows.entries()) {
      const result = rowDeclaration.safeParse(record)
      retain(result.success
        ? { line: index + 1, cells: declared.map(name => result.data[name] ?? null) }
        : { line: index + 1, cells: [], malformed: JSON.stringify(record) ?? String(record) })
    }
  }
  return { columns, rows, limited, unreadable }
}

function formulaLike(cell: Cell | undefined): boolean {
  return typeof cell === 'string' && /^[\s\p{White_Space}]*[=+@-]|\p{Cc}/u.test(cell)
}

function marksColumn(location: WorkflowDiagnosticLocation, column: Column, keys: readonly string[]) {
  if (location.column !== undefined && column.position !== undefined) return location.column === column.position
  return location.field === column.name || (location.key === 'keyFields' && keys.includes(column.name))
}

function SourceTable({ nodeId, name, table, keys, locations, previewRows, t }: {
  nodeId: string
  name: string
  table: z.infer<typeof tableDeclaration>
  keys: readonly string[]
  locations: readonly WorkflowDiagnosticLocation[]
  previewRows: number
  t: Translate
}) {
  const { columns, rows, limited, unreadable } = preview(table, locations, previewRows)
  const slots = Map.groupBy(Object.entries(table.inputs ?? {}), ([, field]) => field)
  const label = t('csvSource', { node: nodeId, source: name })
  return <div className={css.source}>
    <div className={css.scroll} role="region" aria-label={label} tabIndex={0}>
      <table className={css.table}>
        <caption>{label}</caption>
        <thead><tr>
          <th scope="col">{t(table.csv === undefined ? 'csvRecord' : 'csvLine')}</th>
          {columns.map((column, index) => {
            const issue = locations.some(location => marksColumn(location, column, keys))
            const formula = formulaLike(column.name) || rows.some(row => formulaLike(row.cells[index]))
            return <th key={column.position ?? `declared:${column.name}`} scope="col"
              data-host-issue={issue || undefined} data-formula={formula || undefined}>
              <span>{column.name || t('csvUnnamedColumn', { column: column.position ?? index + 1 })}</span>
              {table.columns?.[column.name] && <small>{t('csvColumnType', { type: table.columns[column.name] })}</small>}
              {keys.includes(column.name) && <small>{t('csvKeyColumn')}</small>}
              {slots.get(column.name)?.map(([slot]) => <small key={slot}>{t('csvInputSlot', { slot })}</small>)}
              {issue && <small>{t('csvHostIssue')}</small>}
              {formula && <small>{t('csvFormulaText')}</small>}
            </th>
          })}
        </tr></thead>
        <tbody>{rows.map((row) => {
          const issues = locations.filter(location => location.row === row.line)
          return <tr key={row.line} data-host-issue={issues.length > 0 || row.malformed !== undefined || undefined}
            data-formula={row.cells.some(formulaLike) || undefined}>
            <th scope="row">{row.line}{issues.length > 0 && <small>{t('csvHostIssue')}</small>}</th>
            {row.malformed !== undefined ? <td colSpan={Math.max(1, columns.length)}><code>{row.malformed}</code></td>
              : columns.map((column, index) => {
                const cell = row.cells[index]
                const formula = formulaLike(cell)
                return <td key={column.position ?? `declared:${column.name}`}
                  data-host-issue={issues.some(location => marksColumn(location, column, keys)) || undefined}
                  data-formula={formula || undefined}>
                  {cell}{formula && <small>{t('csvFormulaText')}</small>}
                </td>
              })}
          </tr>
        })}</tbody>
      </table>
    </div>
    {rows.length === 0 && <p>{t('csvNoRows')}</p>}
    {unreadable && <p>{t('csvUnreadable')}</p>}
    {limited && <p>{t('csvLimited', { count: previewRows })}</p>}
  </div>
}

const csvIssues = ['DUPLICATE_BATCH_KEY', 'UNMATCHED_BATCH_KEY', 'OUTPUT_PATH_CONFLICT', 'INVALID_BATCH_CSV',
  'MISSING_BATCH_FIELD', 'INVALID_BATCH_FIELD', 'MISSING_WORKSPACE_FILE'] as const

/** @param failure - Current draft refusal or transport failure.
 * @returns The CSV-specific message key when the Host report identifies a batch issue.
 */
export function csvDiagnosticKey(failure: WorkflowFailure) {
  const location = failure.diagnostic?.location
  return csvIssues.find(code => code === failure.code) ?? (location?.file !== undefined ||
    location?.field?.startsWith('params.batch') || location?.key === 'keyFields' ? 'csvReviewManifest' : undefined)
}

/** @param props - Draft, Host diagnostics and optional regular row limit (integer 1–50, defaults to 8).
 * @returns CSV source previews with Host locations applied only to the matching source.
 */
export function CsvDraftPreview({ nodes, failure, checked, previewRows, onPreviewRowsChange, t }: {
  nodes: WorkflowDraft['nodes']
  failure: WorkflowFailure | null
  checked: boolean
  previewRows?: number
  onPreviewRowsChange?: (count: number) => void
  t: Translate
}) {
  const rowCount = previewRowCount.parse(previewRows)
  const primary = failure?.diagnostic?.location
  const conflict = failure?.diagnostic?.conflict
  const primaryNode = primary?.nodeId ?? failure?.diagnostic?.nodeId
  const locations = [primary && { ...primary, ...(primaryNode && { nodeId: primaryNode }) },
    conflict && { ...conflict, ...(primaryNode && { nodeId: conflict.nodeId ?? primaryNode }) }]
    .filter(location => location !== undefined)
  const tables = nodes.flatMap((node) => {
    if (node.kind !== 'input') return []
    const batch = declarations.safeParse(node.params.batch)
    if (!batch.success) return []
    const sources = Object.entries(batch.data.sources)
    return sources.flatMap(([name, value]) => {
      const table = tableDeclaration.safeParse(value)
      if (!table.success || (table.data.csv === undefined && !Array.isArray(table.data.rows))) return []
      const matching = locations.filter(location => location.nodeId === node.nodeId &&
        (location.file === name || (location.file === undefined && sources.length === 1)))
      return <SourceTable key={JSON.stringify([node.nodeId, name])} nodeId={node.nodeId} name={name} table={table.data}
        keys={batch.data.keyFields ?? []} locations={matching} previewRows={rowCount} t={t} />
    })
  })
  if (tables.length === 0) return null
  return <section className={css.preview} aria-label={t('csvDraftPreview')}>
    <h3>{t('csvDraftPreview')}</h3>
    {onPreviewRowsChange && <label>{t('csvPreviewRows')}{' '}
      <select value={rowCount} onChange={event => onPreviewRowsChange(previewRowCount.parse(Number(event.currentTarget.value)))}>
        {rowOptions.map(count => <option key={count} value={count}>{count}</option>)}
      </select>
    </label>}
    <p>{t('csvUnverifiedPreview')}</p>
    {checked && <p role="status">{t('csvHostChecked')}</p>}
    {tables}
  </section>
}
