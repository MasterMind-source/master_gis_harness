/** Display table values from draft declarations alongside locations supplied by the Host. */
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { WorkflowDraft } from '@deepseek-ai/dsh-schedule/workflow-types'
import { z } from 'zod'
import type { WorkflowDiagnosticLocation, WorkflowFailure } from '../../workflow-types.ts'
import css from './CsvDraftPreview.module.css'

type Translate = TranslateNS<'sidebarRightWorkflow'>
type Cell = string | number | null
type Row = { line: number; cells: Cell[] }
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
const previewLimit = 8

// The browser reads inline draft text only. The Host owns CSV validation and file access.
function *inlineRows(csv: string): Generator<Row | null, void> {
  const field = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|\r|\n|$)/y
  field.lastIndex = csv.startsWith('\uFEFF') ? 1 : 0
  let line = 1
  while (field.lastIndex < csv.length) {
    const start = line
    const cells: string[] = []
    for (;;) {
      const match = field.exec(csv)
      if (!match) {
        yield null
        return
      }
      const value = match[1]?.replaceAll('""', '"') ?? match[2] ?? ''
      cells.push(value)
      line += (value.match(/\r\n|\r|\n/gu)?.length ?? 0)
      if (match[3] === ',') continue
      line++
      break
    }
    yield { line: start, cells }
  }
}

function preview(table: z.infer<typeof tableDeclaration>, locations: readonly WorkflowDiagnosticLocation[]) {
  const declared = Object.keys(table.columns ?? {})
  const rows: Row[] = []
  const flagged = new Set(locations.flatMap(({ row }) => row === undefined ? [] : [row]))
  const lastFlag = Math.max(0, ...flagged)
  let columns: Column[] = declared.map(name => ({ name }))
  let limited = false
  let unreadable = false

  if (table.csv !== undefined) {
    const records = inlineRows(table.csv)
    const header = records.next().value
    const width = header ? header.cells.length : 0
    if (header) {
      const names = header.cells.map(cell => String(cell).trim())
      columns = [...names.map((name, index) => ({ name, position: index + 1 })),
        ...declared.filter(name => !names.includes(name)).map(name => ({ name }))]
    } else unreadable = true
    for (const row of records) {
      if (!row) {
        unreadable = true
        break
      }
      const visible = { line: row.line, cells: row.cells.slice(0, width) }
      if (row.cells.length !== width) unreadable = true
      if (rows.length < previewLimit) rows.push(visible)
      else {
        if (flagged.has(row.line)) rows.push(visible)
        else limited = true
        if (row.line >= lastFlag && limited) break
      }
    }
  } else if (Array.isArray(table.rows)) {
    const records = table.rows
    const indices = new Set([...records.slice(0, previewLimit).keys(),
      ...[...flagged].filter(line => line > previewLimit && line <= records.length).map(line => line - 1)])
    limited = indices.size < records.length
    for (const index of [...indices].sort((a, b) => a - b)) {
      const result = rowDeclaration.safeParse(records[index])
      if (result.success) rows.push({ line: index + 1, cells: declared.map(name => result.data[name] ?? null) })
      else unreadable = true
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

function SourceTable({ nodeId, name, table, keys, locations, t }: {
  nodeId: string
  name: string
  table: z.infer<typeof tableDeclaration>
  keys: readonly string[]
  locations: readonly WorkflowDiagnosticLocation[]
  t: Translate
}) {
  const { columns, rows, limited, unreadable } = preview(table, locations)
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
          return <tr key={row.line} data-host-issue={issues.length > 0 || undefined}
            data-formula={row.cells.some(formulaLike) || undefined}>
            <th scope="row">{row.line}{issues.length > 0 && <small>{t('csvHostIssue')}</small>}</th>
            {columns.map((column, index) => {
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
    {limited && <p>{t('csvLimited', { count: previewLimit })}</p>}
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

/** @param props - Draft values, current Host compile state and any Host diagnostic coordinates.
 * @returns CSV source previews with Host locations applied only to the matching source.
 */
export function CsvDraftPreview({ nodes, failure, checked, t }: {
  nodes: WorkflowDraft['nodes']
  failure: WorkflowFailure | null
  checked: boolean
  t: Translate
}) {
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
        keys={batch.data.keyFields ?? []} locations={matching} t={t} />
    })
  })
  if (tables.length === 0) return null
  return <section className={css.preview} aria-label={t('csvDraftPreview')}>
    <h3>{t('csvDraftPreview')}</h3>
    <p>{t('csvUnverifiedPreview')}</p>
    {checked && <p role="status">{t('csvHostChecked')}</p>}
    {tables}
  </section>
}
