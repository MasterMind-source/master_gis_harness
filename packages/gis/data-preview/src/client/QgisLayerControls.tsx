/** Attribute paging, sorting and selection controls for the displayed Studio layer. */
import { useEffect, useMemo, useState } from 'react'
import type { QgisFrame } from '../types.ts'
import type {
  QgisAttributeOrder, QgisAttributePage, QgisAttributeQuery, QgisFrameKey, QgisInteraction, QgisInteractionResult, QgisLayer, QgisSelect,
} from '../qgis-interaction.ts'
import { QgisFilterBar, QgisStyleEditor } from './QgisLayerEditor.tsx'
import type { GisKey } from './locales.ts'
import css from './GisPreview.module.css'

/** Read a page bound to the currently displayed frame. */
export type QueryQgisAttributes = (frame: QgisFrameKey, query: QgisAttributeQuery, signal: AbortSignal) => Promise<QgisInteractionResult>

/** Apply one Studio mutation, with undefined for an expired or busy pane. */
export type EditQgisLayer = (command: Exclude<QgisInteraction, QgisAttributeQuery>) => Promise<QgisInteractionResult | undefined>

interface LayerControlsProps {
  layer: QgisLayer
  frame: QgisFrame
  signal: AbortSignal
  disabled: boolean
  queryAttributes: QueryQgisAttributes
  apply: EditQgisLayer
  reload: () => void
  t: (key: GisKey) => string
}

const maxOffset = 1_000_000

/** @param props - Layer editor and attribute table inputs from the Studio pane.
 * @returns The active layer's controls and, for vectors, its attribute table.
 */
export function QgisLayerControls(props: LayerControlsProps) {
  if (props.layer.kind === 'raster') return <QgisStyleEditor {...props} columns={[]} />
  return <VectorLayerControls {...props} />
}

function VectorLayerControls({ layer, frame, signal, disabled, queryAttributes, apply, reload, t }: LayerControlsProps) {
  const [offset, setOffset] = useState(0)
  const [limit, setLimit] = useState(25)
  const [orderBy, setOrderBy] = useState<QgisAttributeOrder>()
  const [selectedOnly, setSelectedOnly] = useState(false)
  const [retry, setRetry] = useState(0)
  const [page, setPage] = useState<{ frame: QgisFrameKey; query: QgisAttributeQuery; data: QgisAttributePage }>()
  const [queryError, setQueryError] = useState<'stale' | 'failed' | null>(null)
  const [selectionFailed, setSelectionFailed] = useState(false)
  const [filterResult, setFilterResult] = useState<{ projectRevision: number; matchedCount: number }>()

  const query = useMemo<QgisAttributeQuery>(() => ({
    action: 'query_attributes', layerId: layer.layerId, offset, limit, selectedOnly, ...(orderBy ? { orderBy } : {}),
  }), [layer.layerId, offset, limit, selectedOnly, orderBy])

  useEffect(() => {
    if (disabled) return
    const controller = new AbortController()
    const lifetime = AbortSignal.any([signal, controller.signal])
    setQueryError(null)
    void queryAttributes(frame, query, lifetime).then((reply) => {
      if (lifetime.aborted) return
      if (!reply.ok || reply.result.action !== 'query_attributes') {
        setQueryError(!reply.ok && reply.code === 'STALE' ? 'stale' : 'failed')
        return
      }
      const data = reply.result
      const last = Math.max(0, data.filteredCount - 1)
      if (query.offset > last) {
        setOffset(Math.floor(last / query.limit) * query.limit)
      } else {
        setPage({ frame, query, data })
      }
    }).catch(() => { if (!lifetime.aborted) setQueryError('failed') })
    return () => { controller.abort() }
  }, [disabled, frame, query, queryAttributes, retry, signal])

  const edit = async (command: Exclude<QgisInteraction, QgisAttributeQuery>) => {
    const reply = await apply(command)
    if (reply?.ok && reply.result.action === 'set_layer_filter') {
      setFilterResult(reply.result)
      setOffset(0)
    }
    if (reply && command.action === 'select_features') setSelectionFailed(!reply.ok && reply.code === 'INVALID_INPUT')
    return reply
  }
  const select = (criteria: { mode: 'clear' } | { mode: 'toggle'; fids: QgisAttributePage['selectedFids'] }) => {
    const command: QgisSelect = { action: 'select_features', layerId: layer.layerId, ...criteria }
    void edit(command)
  }

  const data = page?.data
  const matchedCount = filterResult && (page?.frame.projectRevision ?? -1) < filterResult.projectRevision
    ? filterResult.matchedCount : data?.totalCount
  const selected = new Set(data?.selectedFids)
  const current = !disabled && !queryError && page?.frame === frame && page.query === query
  const count = data?.filteredCount ?? 0
  const columns = data?.columns ?? []
  return <>
    <QgisStyleEditor {...{ layer, columns, disabled, t }} apply={edit} />
    <QgisFilterBar {...{ layer, disabled, matchedCount, t }} apply={edit} />
    <section className={css.card} aria-label={t('rows')} aria-busy={!disabled && !current && !queryError}>
      <header className={css.controlRow}>
        <strong className={css.qgisTableTitle}>{t('rows')}</strong>
        <output className={css.badge}>{t('qgisSelected')} {selected.size}</output>
        <label className={css.fieldLabel}>
          <input type="checkbox" checked={selectedOnly} disabled={disabled} onChange={(event) => {
            setSelectedOnly(event.currentTarget.checked)
            setOffset(0)
          }} />
          {t('qgisSelectedOnly')}
        </label>
        <button type="button" className={css.btn} disabled={!current || !selected.size}
          onClick={() => { select({ mode: 'clear' }) }}>{t('qgisClearSelection')}</button>
      </header>
      {queryError && <div role="alert" className={css.alert}>
        {t(queryError === 'stale' ? 'qgisStaleFrame' : 'qgisAttributesFailed')}
        <button type="button" className={css.btn} disabled={disabled}
          onClick={queryError === 'stale' ? reload : () => { setRetry(value => value + 1) }}>{t('retry')}</button>
      </div>}
      {selectionFailed && <div role="alert" className={css.alert}>{t('qgisSelectionFailed')}</div>}
      {data && !data.rows.length && <div className={css.muted}>{t('qgisNoAttributes')}</div>}
      {data && <div className={css.qgisTableWrap} tabIndex={0} role="region" aria-label={t('rows')}>
        <table className={css.table}>
          <thead><tr>
            <th scope="col">{t('qgisFid')}</th>
            {columns.map((column) => {
              const direction = orderBy?.field === column.name ? orderBy.direction : null
              return <th key={column.name} scope="col" aria-sort={direction === 'asc' ? 'ascending'
                : direction === 'desc' ? 'descending' : undefined}>
                <button type="button" className={css.btn} disabled={disabled} onClick={() => {
                  setOrderBy({ field: column.name, direction: direction === 'asc' ? 'desc' : 'asc' })
                  setOffset(0)
                }}>{column.name}{direction && <span aria-hidden="true">{direction === 'asc' ? '↑' : '↓'}</span>}</button>
              </th>
            })}
          </tr></thead>
          <tbody>{data.rows.map((row) => {
            const checked = selected.has(row.fid)
            const toggle = () => { if (current) select({ mode: 'toggle', fids: [row.fid] }) }
            return <tr key={row.fid} className={checked ? css.tableRowSelected : undefined} onClick={toggle}>
              <td><label className={css.fieldLabel}>
                <input type="checkbox" checked={checked} disabled={!current} onChange={toggle}
                  onClick={(event) => { event.stopPropagation() }} />
                {row.fid}
              </label></td>
              {columns.map((column, index) => <td key={column.name}>{row.values[index]?.toString() ?? '—'}</td>)}
            </tr>
          })}</tbody>
        </table>
      </div>}
      <form className={css.controlRow} onSubmit={(event) => {
        event.preventDefault()
        const value = new FormData(event.currentTarget).get('offset')
        if (typeof value === 'string' && value) setOffset(Number(value))
      }}>
        <label className={css.fieldLabel}>{t('qgisRowsPerPage')}
          <select className={css.select} value={limit} disabled={disabled} onChange={(event) => {
            setLimit(Number(event.currentTarget.value))
            setOffset(0)
          }}>
            {[10, 25, 50, 100].map(size => <option key={size}>{size}</option>)}
          </select>
        </label>
        <label className={css.fieldLabel}>{t('qgisOffset')}
          <input type="number" name="offset" key={offset} className={css.input} min={0} max={Math.min(maxOffset, Math.max(0, count - 1))}
            defaultValue={offset} disabled={!current} required />
        </label>
        <button type="submit" className={css.btn} disabled={!current}>{t('qgisGoToOffset')}</button>
        <button type="button" className={css.btn} disabled={!current || !offset}
          onClick={() => { setOffset(Math.max(0, offset - limit)) }}>{t('previous')}</button>
        <button type="button" className={css.btn} disabled={!current || offset >= maxOffset || offset + limit >= count}
          onClick={() => { setOffset(Math.min(offset + limit, maxOffset)) }}>{t('next')}</button>
      </form>
    </section>
  </>
}
