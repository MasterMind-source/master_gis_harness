/** Session-local run selection and display of Host-verified comparison groups. */
import { createRef, useMemo, useState } from 'react'
import { Button, Checkbox } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { WorkflowComparison } from '@deepseek-ai/dsh-schedule/workflow-types'
import type { WorkflowFailure, WorkflowReply, WorkflowRunId, WorkflowRunSummary } from '../../workflow-types.ts'
import type { WorkflowKey } from './locales.ts'
import { comparisonSelection } from './panel.ts'
import css from './RunComparison.module.css'
import pane from './WorkflowPane.module.css'

type Translate = TranslateNS<'sidebarRightWorkflow'>
type RunRequest<T> = (runIds: readonly WorkflowRunId[]) => Promise<WorkflowReply<T>>
const dimensions = ['dataset', 'split', 'unit', 'definition', 'formulaVersion'] as const

function failureMessage({ code }: WorkflowFailure, fallback: WorkflowKey): WorkflowKey {
  switch (code) {
    case 'remote-access/denied': return 'comparisonDenied'
    case 'RUN_NOT_FOUND': return 'comparisonMissingRun'
    case 'STALE_REVISION_OR_LEASE': return 'comparisonStale'
    default: return fallback
  }
}

function ComparisonTable({ report, labels, t }: {
  report: WorkflowComparison
  labels: ReadonlyMap<string, string>
  t: Translate
}) {
  const variants = new Map([...Map.groupBy(report.rows.filter(row => row.incompatible), row => row.metric)]
    .map(([metric, rows]) => [metric, {
      differences: dimensions.filter(field => rows.some(row => row[field] !== rows[0]?.[field])),
      runs: new Set(rows.flatMap(row => row.cells.filter(cell => cell.observations.length > 0).map(cell => cell.runId))),
    }]))
  const hasDelta = report.rows.some(row => row.cells.some(cell => cell.delta !== null))
  return <>
    {!hasDelta && <p role="status">{t('comparisonNoDeltas')}</p>}
    <div className={css.scroll} tabIndex={0} role="region" aria-label={t('comparisonResults')}>
      <table className={css.table} aria-label={t('comparisonResults')}>
        <thead><tr>
          <th scope="col">{t('comparisonMetric')}</th>
          {report.runIds.map((id, index) => <th key={id} scope="col">
            {labels.get(id) ?? id}{' '}
            <small>{t(index === 0 ? 'comparisonBaseline' : 'comparisonValueAndDelta')}</small>
          </th>)}
        </tr></thead>
        <tbody>{report.rows.map((row) => {
          const variant = variants.get(row.metric)
          return <tr key={row.group}>
            <th scope="row">
              <strong>{row.metric}</strong>
              <small>{row.dataset} / {row.split}</small>
              <small>{t('comparisonUnitValue', row)}</small>
              <small>{t('comparisonDefinitionValue', row)}</small>
              <small>{t('comparisonFormulaValue', row)}</small>
              {row.incompatible && <>
                <span className={`${pane.badge} ${pane.attention} ${css.badge}`}>{t('comparisonIncompatible')}</span>
                <small>{variant?.differences.length ? t('comparisonDifferences', {
                  fields: variant.differences.map(field => t(`comparisonField_${field}`)).join(' · '),
                }) : t('comparisonSeparateGroups')}</small>
              </>}
            </th>
            {row.cells.map(({ runId, observations, delta }, index) => <td key={runId}>
              {observations.length === 0 ? (
                variant?.runs.has(runId)
                  ? <span className={`${pane.badge} ${pane.attention} ${css.badge}`}>{t('comparisonOtherGroup')}</span>
                  : <small>{t('comparisonMissing')}</small>
              ) : <>
                {observations.map(({ value }) => typeof value === 'boolean'
                  ? t(value ? 'comparisonTrue' : 'comparisonFalse') : String(value)).join(', ')}
                {index > 0 && <small>{delta === null ? t('comparisonNoDelta') : t('comparisonDelta', {
                  value: delta > 0 ? `+${delta}` : String(delta),
                })}</small>}
              </>}
            </td>)}
          </tr>
        })}</tbody>
      </table>
    </div>
  </>
}

function downloadCsv(csv: string): void {
  const anchor = document.createElement('a')
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
  try {
    anchor.href = url
    anchor.download = 'workflow-comparison.csv'
    document.body.append(anchor)
    anchor.click()
  } finally {
    anchor.remove()
    // The browser starts consuming the download URL after the click handler returns.
    setTimeout(() => { URL.revokeObjectURL(url) }, 0)
  }
}

/**
 * Render the comparison chooser and its report for the current Session.
 * @param props - Current Session inventory, authorized requests, and localized labels.
 * @returns The expandable comparison card.
 */
export function RunComparison({ runs, compareRuns, exportRunComparison, disabled, t }: {
  runs: readonly WorkflowRunSummary[]
  compareRuns: RunRequest<WorkflowComparison>
  exportRunComparison: RunRequest<string> | undefined
  disabled: boolean
  t: Translate
}) {
  const [selection, setSelection] = useState<readonly WorkflowRunId[]>([])
  const names = Map.groupBy(runs, run => run.name)
  const labels = new Map(runs.map(({ runId, name }) => [runId, names.get(name)?.length === 1
    ? name : t('comparisonRunLabel', { name, id: runId })]))
  const { runIds, key } = comparisonSelection(runs, selection)
  // React detaches the previous ref on commit, invalidating pending replies without remounting the controls.
  const scope = useMemo(() => ({ key, card: createRef<HTMLDetailsElement>() }), [key])
  const [result, setResult] = useState<{
    scope: typeof scope
    report?: WorkflowComparison | undefined
    pending?: 'compare' | 'export'
    failure?: WorkflowKey
  }>()
  const { report, pending, failure } = result?.scope === scope ? result : {}
  const stale = result !== undefined && result.scope !== scope
  const current = report?.runIds.length === runIds.length && report.runIds.every((id, index) => id === runIds[index])
    ? report : undefined
  const blocked = disabled || pending !== undefined

  function changeSelection(next: readonly WorkflowRunId[]) {
    setSelection(next)
    setResult(undefined)
  }

  function fail(reply: WorkflowFailure, operation: 'compare' | 'export') {
    const invalid = reply.code === 'RUN_NOT_FOUND' || reply.code === 'STALE_REVISION_OR_LEASE' ||
      (operation === 'compare' && reply.code === 'remote-access/denied')
    const failure = failureMessage(reply, operation === 'compare' ? 'comparisonRequestFailed' : 'comparisonExportFailed')
    setResult({ scope, failure, report: invalid ? undefined : current })
  }

  async function compare() {
    if (blocked || runIds.length < 2) return
    setResult({ scope, report: current, pending: 'compare' })
    const reply = await compareRuns(runIds)
    if (!scope.card.current) return
    if (reply.ok) setResult({ scope, report: reply.value })
    else fail(reply, 'compare')
  }

  async function download() {
    if (blocked || !current || !exportRunComparison) return
    setResult({ scope, report: current, pending: 'export' })
    const reply = await exportRunComparison(runIds)
    if (!scope.card.current) return
    if (!reply.ok) {
      fail(reply, 'export')
      return
    }
    try {
      downloadCsv(reply.value)
      setResult({ scope, report: current })
    } catch (_downloadError) {
      setResult({ scope, report: current, failure: 'comparisonDownloadFailed' })
    }
  }

  return <details ref={scope.card} className={pane.card}>
    <summary>{t('comparisonTitle')}</summary>
    <div className={pane.stack}>
      <fieldset className={css.choices} disabled={blocked}>
        <legend>{t('comparisonSelectRuns')}</legend>
        {runs.map(({ runId, name }) => <Checkbox key={runId} label={labels.get(runId) ?? name} checked={runIds.includes(runId)}
          onChange={(checked) => { changeSelection(checked ? [...runIds, runId] : runIds.filter(id => id !== runId)) }} />)}
      </fieldset>
      {runIds.length < 2 ? <p className={pane.muted}>{t('comparisonChooseRuns')}</p> :
        <label className={`${pane.row} ${css.baseline}`}>
          {t('comparisonBaseline')}
          <select value={runIds[0]} disabled={blocked} onChange={(event) => {
            const choice = runIds.find(id => id === event.target.value)
            if (choice) changeSelection([choice, ...runIds.filter(id => id !== choice)])
          }}>
            {runIds.map(id => <option key={id} value={id}>{labels.get(id)}</option>)}
          </select>
        </label>}
      <div className={pane.row}>
        <Button size="sm" variant="outline" disabled={blocked || runIds.length < 2} onClick={() => { void compare() }}>
          {t(pending === 'compare' ? 'comparisonLoading' : 'comparisonSubmit')}
        </Button>
        {exportRunComparison && <Button size="sm" variant="outline" disabled={blocked || !current}
          onClick={() => { void download() }}>{t(pending === 'export' ? 'comparisonExporting' : 'comparisonDownload')}</Button>}
      </div>
      {stale && runIds.length >= 2 && <p role="status">{t('comparisonStale')}</p>}
      {failure && <p className={pane.alert} role="alert">{t(failure)}</p>}
      {current && (current.rows.length > 0 ? <ComparisonTable report={current} labels={labels} t={t} />
        : <p role="status">{t('comparisonEmpty')}</p>)}
    </div>
  </details>
}
