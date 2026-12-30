/** Workflow status, manual controls, and evidence inspection in the right sidebar. */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { Button, writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  WorkflowActionErrorCode, WorkflowArtifactView, WorkflowFailure, WorkflowHardwareStatusView,
  WorkflowJson, WorkflowNodeEvidencePageView, WorkflowNodeId, WorkflowNodeView, WorkflowRunId, WorkflowRunSnapshotView,
} from '../../workflow-types.ts'
import { approvalKeys, canSubmit, nodeDurationMs, type createWorkflowPanel, type WorkflowCommand } from './panel.ts'
import { WorkflowCanvas } from './canvas/WorkflowCanvas.tsx'
import { RunComparison } from './RunComparison.tsx'
import css from './WorkflowPane.module.css'

type Translate = TranslateNS<'sidebarRightWorkflow'>

/** Slot runtime props, Workflow callbacks, and the Workflow dictionary. */
export type WorkflowPaneProps = PropsRuntime<'sidebar.right.pane.tab'> &
  InjectFace<ReturnType<typeof createWorkflowPanel>> & PropsLocale<'sidebarRightWorkflow'>

const commandKinds = ['run', 'pause', 'resume', 'cancel'] as const
const backendNames = { cuda: 'CUDA', rocm: 'ROCm', mps: 'MPS', cpu: 'CPU' } as const
const backends = ['cuda', 'rocm', 'mps', 'cpu'] as const
const nodeStates = ['draft', 'awaiting_approval', 'approved', 'pending', 'ready', 'running', 'paused',
  'completed', 'succeeded', 'failed', 'cancelled', 'quarantined', 'blocked', 'skipped'] as const
const failureCodes = ['STALE_REVISION_OR_LEASE', 'APPROVAL_DIGEST_MISMATCH', 'SESSION_BUSY', 'POLICY_DENIED',
  'GPU_QUARANTINED', 'TRANSPORT'] as const satisfies readonly (WorkflowActionErrorCode | 'TRANSPORT')[]

function nodeStatusLabel(state: WorkflowNodeView['state'], t: Translate) {
  if (state === 'dirty') return t('nodeDirty')
  const key = nodeStates.find(entry => entry === state)
  return key === undefined ? state : t(key)
}

function FailureNotice({ failure, t, read }: {
  failure: WorkflowFailure
  t: Translate
  read?: boolean
}) {
  const known = failureCodes.find(code => code === failure.code)
  return <p className={css.alert} role="alert">
    <code>{failure.code}</code> {read ? t('readFailed') : t(known ?? 'refused')}
    {failure.message && <> {failure.message}</>}
  </p>
}

function Hardware({ status, t }: {
  status: WorkflowHardwareStatusView
  t: Translate
}) {
  const leases = status.activeLeases
  return <section className={css.card} aria-label={t('hardware')}>
    <h3>{t('hardware')}</h3>
    {status.quarantinedGpuUuids.length > 0 && <div className={css.warning} role="alert">
      <strong>{t('quarantine')}</strong>
      <ul>{status.quarantinedGpuUuids.map(uuid => <li key={uuid}><code>{uuid}</code></li>)}</ul>
    </div>}
    <p>{leases ? t('leases', { count: leases.count, cpu: leases.cpuThreads, ram: leases.ramMiB }) : t('brokerUnavailable')}</p>
    <ul className={css.backends}>
      {backends.map((backend) => {
        const entry = status.backends[backend]
        const availability = entry.runnableInSandbox ? 'runnable' : entry.detected ? 'detected' : 'unavailable'
        return <li key={backend}>
          <strong>{backendNames[backend]}</strong> {t(availability)} · {t(`tier_${entry.isolationTier}`)}
        </li>
      })}
    </ul>
  </section>
}

function Counters({ run, t }: { run: WorkflowRunSnapshotView; t: Translate }) {
  return <>
    <span>{t('revision', { revision: run.revision })}</span>
    <span>{t('leaseGeneration', { generation: run.leaseGeneration })}</span>
  </>
}

function RunStage({ run, t }: { run: WorkflowRunSnapshotView; t: Translate }) {
  const completed = run.nodes.filter(node => !node.dirty && (node.state === 'completed' || node.state === 'succeeded'))
  const active = run.nodes.filter(node => node.state === 'running')
  const blockers = run.nodes.filter(node => node.state === 'blocked' || node.state === 'failed' || node.state === 'quarantined')
  return <>
    <div className={css.row}>
      <span className={`${css.badge} ${run.state === 'quarantined' ? css.attention : ''}`}>{t(run.queued ? 'queued' : run.state)}</span>
      <span>{t('nodes')} · {t('completed')} {completed.length} / {run.nodes.length}</span>
      {run.state !== 'awaiting_approval' && <Counters run={run} t={t} />}
    </div>
    {active.map(node => <p key={node.nodeId}>
      {nodeStatusLabel(node.state, t)} · {node.label ?? node.nodeId}
      {node.fanOutProgress && <> · {t('samples', node.fanOutProgress)}</>}
    </p>)}
    {blockers.map(node => <p key={node.nodeId} className={css.warning}>
      <strong>{nodeStatusLabel(node.state, t)} · {node.label ?? node.nodeId}</strong>
      {node.diagnostic && <> · {t('evidenceDiagnostic')} <code>{node.diagnostic}</code></>}
    </p>)}
  </>
}

function Approval({ run, disabled, approve, t }: {
  run: WorkflowRunSnapshotView
  disabled: boolean
  approve: () => void
  t: Translate
}) {
  const [copied, setCopied] = useState<boolean>()
  const [question, ...impact] = run.displayReason ? t('approvalReason', run.displayReason).split('\n') : []
  return <section className={`${css.card} ${css.approval}`} aria-label={t('approval')}>
    <h3>{t('approval')}</h3>
    {question && <strong>{question}</strong>}
    {impact.length > 0 && <p className={css.reason}>{impact.join('\n')}</p>}
    <div className={css.row}><Counters run={run} t={t} /></div>
    <dl className={css.digests}>
      {approvalKeys.map(key => <div key={key} className={css.digest}>
        <dt>{t(key)}</dt>
        <dd><code title={run[key]}>{shortDigest(run[key])}</code></dd>
        <Button size="sm" variant="outline" aria-label={t('copyDigest', { digest: t(key) })}
          onClick={() => { void writeClipboard(run[key]).then(setCopied) }}>{t('copy')}</Button>
      </div>)}
    </dl>
    <Button size="sm" variant="primary" disabled={disabled} onClick={approve}>{t('approve')}</Button>
    {copied !== undefined && <p role={copied ? 'status' : 'alert'}>{t(copied ? 'copied' : 'copyFailed')}</p>}
  </section>
}

function approvalKey(run: WorkflowRunSnapshotView): string {
  return JSON.stringify([run.runId, run.revision, run.leaseGeneration, ...approvalKeys.map(key => run[key])])
}

function shortDigest(value: string): string {
  return value.length > 16 ? `${value.slice(0, 12)}…${value.slice(-4)}` : value
}

const receiptLabels = {
  current: 'receiptCurrent',
  historical: 'receiptHistorical',
  incomplete: 'receiptIncomplete',
} as const

const factLabels = {
  durationMs: 'evidenceDuration',
  startedAt: 'evidenceStarted',
  finishedAt: 'evidenceFinished',
  fileBytes: 'evidenceFileSize',
} as const
const factLabelNames = ['durationMs', 'startedAt', 'finishedAt', 'fileBytes'] as const
const factPreviewLimit = 12

function factRecord(value: WorkflowJson): value is Readonly<Record<string, WorkflowJson>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function RawEvidence({ data, t }: { data: WorkflowJson; t: Translate }) {
  const [open, setOpen] = useState(false)
  return <details onToggle={(event) => { setOpen(event.currentTarget.open) }}>
    <summary>{t('evidenceRawJson')}</summary>
    {open && <pre className={css.json}>{JSON.stringify(data, null, 2)}</pre>}
  </details>
}

function FactSummary({ data, t }: { data: WorkflowJson; t: Translate }) {
  const entries: readonly WorkflowJson[] = factRecord(data) ? Object.entries(data).map(([name, value]) => ({ name, value }))
    : data !== null && typeof data === 'object' ? data : []
  const rows = new Map<string, { name: string; value: string | number | boolean; unit: string; context: string }>()
  for (const entry of entries) {
    if (!factRecord(entry)) continue
    const { name, value, unit, dataset, split } = entry
    if (typeof name !== 'string' || (typeof value !== 'number' && typeof value !== 'boolean' && typeof value !== 'string')) continue
    const context = [dataset, split].filter((part): part is string => typeof part === 'string' && part.length > 0).join(' · ')
    rows.set(JSON.stringify([name, context, value, unit]), { name, value, unit: typeof unit === 'string' ? unit : '', context })
    if (rows.size === factPreviewLimit) break
  }
  return <>
    <p className={css.muted}>{t('evidenceFactCount', { count: entries.length })}</p>
    {rows.size > 0 && <dl className={css.evidenceFields}>
      {Array.from(rows, ([key, { name, value, unit, context }]) => {
        const label = factLabelNames.find(entry => entry === name)
        const date = (label === 'startedAt' || label === 'finishedAt') && typeof value !== 'boolean' ? new Date(value) : undefined
        const timestamp = date && Number.isFinite(date.valueOf()) ? date.toISOString() : undefined
        const formatted = typeof value === 'boolean' ? t(value ? 'comparisonTrue' : 'comparisonFalse')
          : label === 'durationMs' ? t('evidenceMilliseconds', { value })
            : label === 'fileBytes' ? t('evidenceBytes', { value }) : [value, unit].filter(part => part !== '').join(' ')
        return <div key={key}>
          <dt>{label ? t(factLabels[label]) : name.replace(/([a-z\d])([A-Z])/gu, '$1 $2').replace(/_/gu, ' ')}</dt>
          <dd>{timestamp ? <time dateTime={timestamp}>{timestamp}</time> : formatted}
            {context && <span className={css.muted}> · {context}</span>}
          </dd>
        </div>
      })}
    </dl>}
  </>
}

function ReceiptEvidence({ item, t }: { item: WorkflowNodeEvidencePageView['items'][number]; t: Translate }) {
  if (item.status === 'verification_failed') {
    return <p className={css.warning}>{t('receiptVerificationFailed')} · #{item.executionSeq}</p>
  }
  return <details>
    <summary>{t(receiptLabels[item.status])} · #{item.executionSeq} · {t('revision', { revision: item.revision })}
      {item.itemKey && <> · {item.itemKey}</>}
    </summary>
    <div className={css.receiptBody}>
      <dl className={css.evidenceFields}>
        <div><dt>{t('evidenceReceiptDigest')}</dt>
          <dd><code title={item.receiptDigest}>{t('digestAlgorithm')} {shortDigest(item.receiptDigest)}</code></dd>
        </div>
        {item.status === 'current' && <>
          {item.outputsDigest && <div><dt>{t('evidenceOutputsDigest')}</dt><dd><code>{item.outputsDigest}</code></dd></div>}
          {item.verifiedFactsDigest && <div><dt>{t('evidenceFactsDigest')}</dt><dd><code>{item.verifiedFactsDigest}</code></dd></div>}
          {item.outputPorts.length > 0 && <div><dt>{t('evidenceOutputPorts')}</dt><dd>{item.outputPorts.join(', ')}</dd></div>}
        </>}
      </dl>
      {item.status === 'current' && item.verifiedFacts.length > 0 && <>
        <h5>{t('facts')}</h5>
        <FactSummary data={item.verifiedFacts} t={t} />
      </>}
      {item.outputArtifacts.length > 0 && <>
        <h5>{t('artifactEvidence')}</h5>
        <ul className={css.stack}>
          {item.outputArtifacts.map(artifact => <li key={artifact.path} className={css.artifact}>
            <code>{artifact.path}</code>
            <div className={css.row}>
              <span className={css.badge}>{t(artifact.publicationState)}</span>
              {artifact.sizeBytes !== null && <span>{t('evidenceBytes', { value: artifact.sizeBytes })}</span>}
            </div>
            <span title={artifact.sha256}><code>{t('digestAlgorithm')} {shortDigest(artifact.sha256)}</code></span>
          </li>)}
        </ul>
      </>}
      <RawEvidence data={{ ...item }} t={t} />
    </div>
  </details>
}

type InspectorControls = Pick<WorkflowPaneProps, 'inspectNode' | 'openArtifact' | 't'>

function NodeInspector({ runId, runVersion, node, artifacts, inspectNode, openArtifact, t }: InspectorControls & {
  runId: WorkflowRunId
  runVersion: string | undefined
  node: WorkflowNodeView
  artifacts: readonly WorkflowArtifactView[]
}) {
  const [scope, setScope] = useState<'current' | 'history'>('current')
  const inspector = useMemo(() => inspectNode(runId, node.nodeId, scope), [inspectNode, runId, node.nodeId, scope, runVersion])
  const { busy, page, failure } = useSyncExternalStore(inspector.subscribe, inspector.getSnapshot)
  const facts = scope === 'current' && page?.items.length === 0 ? node.verifiedFacts : undefined
  const progress = node.fanOutProgress
  return <section className={css.card} aria-label={node.label ?? node.nodeId}>
    <h3>{node.label ?? node.nodeId}</h3>
    <p className={css.muted}>{node.toolName}</p>
    <dl className={css.evidenceFields}>
      <div><dt>{t('evidenceStatus')}</dt><dd className={css.row}>
        <span className={css.badge}>{nodeStatusLabel(node.state, t)}</span>
        <span className={css.badge}>{t(node.verified ? 'verified' : 'unverified')}</span>
      </dd></div>
      <div><dt>{t('evidenceAttempt')}</dt><dd>{node.attempt}</dd></div>
      {progress && <div><dt>{t('evidenceSamples')}</dt><dd>{t('samples', progress)}</dd></div>}
      {node.diagnostic && <div><dt>{t('evidenceDiagnostic')}</dt><dd><code>{node.diagnostic}</code></dd></div>}
    </dl>
    {facts && <>
      <h4>{t('facts')}</h4>
      <div className={css.row}>
        {t('source')} {facts.sources.map(source => <code key={source} className={css.badge}>{source}</code>)}
      </div>
      <FactSummary data={facts.facts} t={t} />
      <RawEvidence data={facts.facts} t={t} />
    </>}
    <h4>{t('receiptEvidence')}</h4>
    <div className={css.row}>
      <Button size="sm" variant="outline" aria-pressed={scope === 'current'}
        onClick={() => { setScope('current') }}>{t('receiptCurrentScope')}</Button>
      <Button size="sm" variant="outline" aria-pressed={scope === 'history'}
        onClick={() => { setScope('history') }}>{t('receiptHistoryScope')}</Button>
    </div>
    <div aria-busy={busy}>
      {page?.items.length === 0 && <p className={css.muted}>{t('receiptEmpty')}</p>}
      {page?.items.map(item => <ReceiptEvidence key={item.executionSeq} item={item} t={t} />)}
      {page && page.nextOffset !== null && <Button size="sm" variant="outline" disabled={busy}
        onClick={() => { void inspector.read(true) }}>{t('receiptLoadMore')}</Button>}
      {failure && <>
        <p role="alert" className={css.alert}>
          {t(failure.code === 'INVALID_STEP_RECEIPT' ? 'receiptVerificationFailed' : 'receiptReadFailed')}
        </p>
        <Button size="sm" variant="outline" onClick={() => { void inspector.read() }}>{t('refresh')}</Button>
      </>}
    </div>
    {artifacts.length > 0 && <>
      <h4>{t('artifacts')}</h4>
      <ul className={css.stack}>
        {artifacts.map(artifact => <li key={artifact.artifactId} className={css.artifact}>
          <code>{artifact.artifactPath}</code>
          <div className={css.row}>
            <span className={css.badge}>{t(artifact.publicationState)}</span>
            <code title={artifact.sha256}>{t('digestAlgorithm')} {shortDigest(artifact.sha256)}</code>
          </div>
          <Button size="sm" variant="outline"
            disabled={!openArtifact || artifact.publicationState === 'intent_recorded' || artifact.publicationState === 'rolled_back'}
            onClick={() => { void openArtifact?.(artifact) }}>{t('jump')}</Button>
        </li>)}
      </ul>
    </>}
  </section>
}

function Reduction({ node, run, t }: { node: WorkflowNodeView; run: WorkflowRunSnapshotView; t: Translate }) {
  if (node.state === 'running') return <p>{t('aggregating')}</p>
  if (node.state === 'skipped') return <p>{t('reduceDisabled')}</p>
  if (node.state === 'cancelled') return <p>{t('reduceCancelled')}</p>
  if (node.state === 'completed') {
    const result = node.reduction
    if (result?.completedCount === undefined || result.skippedCount === undefined) return <p>{t('reduceMissing')}</p>
    if (!result.completedCount) return <p>{t('reduceEmpty', { count: result.skippedCount })}</p>
    return <>
      <p>{t('reduceCounts', result)}</p>
      <div className={css.row}>
        {(['min', 'mean', 'median', 'max'] as const).map(metric => result[metric] !== undefined &&
          <span key={metric}>{t(metric, { value: result[metric] })}</span>)}
      </div>
      <p>{result.chartTruncated !== undefined && t(result.chartTruncated ? 'chartLimited' : 'chartReady')}
        {result.sampled && <> · {t('sampled')}</>}{result.truncated && <> · {t('truncated')}</>}
      </p>
    </>
  }
  if (node.state === 'failed' || run.state === 'failed' || run.state === 'quarantined') {
    const code = (['INVALID_REDUCE_INPUT', 'UNAPPROVED_REDUCE_SKIP', 'ALL_REDUCE_ITEMS_SKIPPED'] as const)
      .find(key => key === node.diagnostic)
    return <p className={css.warning}>{t(code ?? 'reduceStopped')} {node.diagnostic && <code>{node.diagnostic}</code>}</p>
  }
  const parent = run.workflow?.edges.find(edge => edge.toNodeId === node.nodeId)?.fromNodeId
  const ready = run.nodes.some(entry => entry.nodeId === parent && entry.verified)
  return <p>{t(ready ? 'reduceReady' : 'reduceWaiting')}</p>
}

function RunNodes({ run, runVersion, disabled, execute, inspectNode, openArtifact, t }: InspectorControls & {
  run: WorkflowRunSnapshotView
  runVersion: string | undefined
  disabled: boolean
  execute: (command: WorkflowCommand) => void
}) {
  const [nodeId, setNodeId] = useState<WorkflowNodeId>()
  const selected = run.nodes.find(node => node.nodeId === nodeId)
  return <>
    {run.nodes.length > 0 && <section className={css.card} aria-label={t('nodes')}>
      <h3>{t('nodes')}</h3>
      <ol className={css.stack}>
        {run.nodes.map((node) => {
          const command: WorkflowCommand = { kind: 'node', nodeId: node.nodeId }
          const label = node.label ?? node.nodeId
          const progress = node.fanOutProgress
          const duration = nodeDurationMs(node)
          return <li key={node.nodeId} className={css.node}>
            <div className={css.row}>
              <Button size="sm" variant="ghost" className={css.nodeName} aria-pressed={selected === node}
                onClick={() => { setNodeId(node.nodeId) }}>{label}</Button>
              <Button size="sm" variant="outline" aria-label={t('nodeAction', { node: label })}
                disabled={disabled || !canSubmit(run, command)} onClick={() => { execute(command) }}>{t('runNode')}</Button>
            </div>
            <div className={css.row}>
              <span className={css.badge}>{nodeStatusLabel(node.state, t)}</span>
              {node.dirty && <span className={`${css.badge} ${css.attention}`}>{t('dirty')}</span>}
              <span className={css.badge}>{t(node.verified ? 'verified' : 'unverified')}</span>
              {progress && <span className={css.muted}>{t('samples', { completed: progress.completed, total: progress.total })}</span>}
            </div>
            {duration !== undefined && <p>{t('evidenceDuration')} · {t('evidenceMilliseconds', { value: duration })}</p>}
            {progress && <p>{t('sampleOutcomes', progress)}
              {progress.aborted > 0 && <> · {t('sampleAborted', progress)}</>}
              {(progress.running > 0 || progress.pending > 0) && <> · {t('sampleActive', progress)}</>}
            </p>}
            {node.kind === 'reduce' && <Reduction node={node} run={run} t={t} />}
            {node.dirty && node.invalidationReasons?.map(reason => <p key={reason} className={css.muted}>{reason}</p>)}
          </li>
        })}
      </ol>
    </section>}
    {selected && <NodeInspector key={selected.nodeId} node={selected} runId={run.runId} runVersion={runVersion} inspectNode={inspectNode}
      artifacts={run.artifacts.filter(artifact => artifact.nodeId === selected.nodeId)} openArtifact={openArtifact} t={t} />}
  </>
}

/**
 * Render the selected run and expose explicit, state-gated operator controls.
 * @param props - The tab framework and Session-bound Workflow view.
 * @returns The Workflow tab body.
 */
export function WorkflowPane({
  sessionId, useAccess, useTabInfo, useWorkflow, refresh, selectRun, execute, openArtifact, openCanvas,
  compareRuns, exportRunComparison, validateDraft, saveDraft, inspectNode, t,
}: WorkflowPaneProps) {
  const { tab: { actions, kind, navigation } } = useTabInfo()
  const canCompare = useAccess('gisWorkflowDag/compareRuns')
  const canExport = useAccess('gisWorkflowDag/exportRunComparison')
  const isCanvas = kind === 'workflow-canvas'
  const params = navigation.params
  const canvasRunId = isCanvas && params && 'workflowRunId' in params ? params.workflowRunId : undefined
  useEffect(() => actions.bindCommands({ refresh }), [actions, refresh])
  const { run, runId, runVersion, runs, hardware, busy, readFailure, actionFailure, approvalCurrent } = useWorkflow(state => state)
  useEffect(() => {
    if (!busy && canvasRunId && canvasRunId !== runId && runs?.some(entry => entry.runId === canvasRunId)) selectRun(canvasRunId)
  }, [busy, canvasRunId, runId, runs, selectRun])
  const selectedCanvasRun = !canvasRunId || run?.runId === canvasRunId ? run : undefined
  const [navigationFailed, setNavigationFailed] = useState(false)
  const disabled = busy || readFailure !== undefined

  async function navigate(open: () => void | Promise<void>) {
    setNavigationFailed(false)
    try {
      await open()
    } catch (_navigationError) {
      setNavigationFailed(true)
    }
  }

  if (isCanvas) {
    const active = selectedCanvasRun
    return <section className={css.pane} aria-label={t('canvasTitle')}>
      <header className={css.toolbar}>
        <h2>{active?.name ?? t('canvasTitle')}</h2>
        <Button size="sm" variant="outline" disabled={busy} onClick={refresh}>{t('refresh')}</Button>
      </header>
      {readFailure && <FailureNotice t={t} failure={readFailure} read />}
      {actionFailure && <FailureNotice t={t} failure={actionFailure} />}
      {navigationFailed && <p className={css.alert} role="alert">{t('navigationFailed')}</p>}
      {active && <RunStage run={active} t={t} />}
      {active?.workflow && <WorkflowCanvas key={active.runId} run={active} workflow={active.workflow} t={t}
        disabled={disabled} validateDraft={validateDraft} saveDraft={saveDraft} refresh={refresh}
        execute={(command) => { void execute(active, command) }}
        renderApproval={blocked => approvalCurrent && <Approval key={approvalKey(active)} t={t} run={active}
          disabled={blocked || !canSubmit(active, { kind: 'approve' })}
          approve={() => { void execute(active, { kind: 'approve' }) }} />}
        renderEvidence={(nodeId) => {
          const node = active.nodes.find(entry => entry.nodeId === nodeId)
          return node && <NodeInspector key={nodeId} node={node} runId={active.runId} runVersion={runVersion} inspectNode={inspectNode}
            t={t} artifacts={active.artifacts.filter(artifact => artifact.nodeId === nodeId)}
            openArtifact={openArtifact && ((artifact) => { void navigate(() => openArtifact(artifact)) })} />
        }} />}
      {busy && !active && <p role="status">{t('loading')}</p>}
      {!busy && !readFailure && !active && !runs?.some(entry => entry.runId === canvasRunId) && <p>{t('missingRun')}</p>}
    </section>
  }

  return <section className={css.pane} aria-label={t('title')}>
    <header className={css.stack}>
      <div className={css.toolbar}>
        {runs && runs.length > 1 ? <select aria-label={t('selectRun')} disabled={busy} value={runId ?? ''}
          onChange={(event) => {
            const choice = runs.find(candidate => candidate.runId === event.target.value)
            if (choice) selectRun(choice.runId)
          }}>
          {runs.map(entry => <option key={entry.runId} value={entry.runId}>{entry.name}</option>)}
        </select> : <h2>{run?.name ?? t('title')}</h2>}
        <Button size="sm" variant="outline" disabled={busy} onClick={refresh}>{t('refresh')}</Button>
      </div>
      {run && <RunStage run={run} t={t} />}
      {run && run.state !== 'awaiting_approval' && (run.approvedBy || run.approvedAt) && <p className={css.muted}>
        {run.approvedBy && t('approvedBy', { name: run.approvedBy })}
        {run.approvedAt && <> <time dateTime={run.approvedAt}>{run.approvedAt}</time></>}
      </p>}
    </header>
    {readFailure && <FailureNotice t={t} failure={readFailure} read />}
    {actionFailure && <FailureNotice t={t} failure={actionFailure} />}
    {navigationFailed && <p className={css.alert} role="alert">{t('navigationFailed')}</p>}
    {busy && !runs && <p className={css.muted} role="status">{t('loading')}</p>}
    {runs?.length === 0 && <p className={css.muted}>{t('empty')}</p>}
    {run && approvalCurrent && <Approval key={approvalKey(run)} run={run} t={t}
      disabled={disabled || !canSubmit(run, { kind: 'approve' })}
      approve={() => { void execute(run, { kind: 'approve' }) }} />}
    {canCompare && compareRuns && runs && runs.length > 1 && <RunComparison key={sessionId} runs={runs} t={t}
      compareRuns={compareRuns} exportRunComparison={canExport ? exportRunComparison : undefined} disabled={disabled} />}
    {hardware && <Hardware status={hardware} t={t} />}
    {run && <>
      <div className={css.row}>
        {commandKinds.map(kind => <Button key={kind} size="sm" variant={kind === 'run' ? 'primary' : 'outline'}
          disabled={disabled || !canSubmit(run, { kind })} onClick={() => { void execute(run, { kind }) }}>{t(kind)}</Button>)}
        {openCanvas && <Button size="sm" variant="outline"
          onClick={() => { void navigate(() => openCanvas(run.runId)) }}>{t('canvas')}</Button>}
      </div>
      <RunNodes key={run.runId} run={run} runVersion={runVersion} inspectNode={inspectNode}
        disabled={disabled} execute={(command) => { void execute(run, command) }}
        openArtifact={openArtifact && ((artifact) => { void navigate(() => openArtifact(artifact)) })} t={t} />
    </>}
  </section>
}
