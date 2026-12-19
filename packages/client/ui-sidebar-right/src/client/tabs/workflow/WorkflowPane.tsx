/** Workflow status, manual controls, and evidence inspection in the right sidebar. */
import { useEffect, useState } from 'react'
import { Button, writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  WorkflowActionErrorCode, WorkflowArtifactView, WorkflowFailure, WorkflowHardwareStatusView,
  WorkflowNodeId, WorkflowNodeView, WorkflowRunSnapshotView,
} from '../../workflow-types.ts'
import { approvalKeys, canSubmit, type createWorkflowPanel, type WorkflowCommand } from './panel.ts'
import { WorkflowCanvas } from './canvas/WorkflowCanvas.tsx'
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

function Approval({ run, disabled, approve, t }: {
  run: WorkflowRunSnapshotView
  disabled: boolean
  approve: () => void
  t: Translate
}) {
  const [copied, setCopied] = useState<boolean>()
  return <section className={`${css.card} ${css.approval}`} aria-label={t('approval')}>
    <h3>{t('approval')}</h3>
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

function shortDigest(value: string): string {
  return value.length > 16 ? `${value.slice(0, 12)}…${value.slice(-4)}` : value
}

function NodeInspector({ node, artifacts, openArtifact, t }: {
  node: WorkflowNodeView
  artifacts: readonly WorkflowArtifactView[]
  openArtifact: ((artifact: WorkflowArtifactView) => void) | undefined
  t: Translate
}) {
  const evidence = node.verifiedFacts
  return <section className={css.card} aria-label={node.label ?? node.nodeId}>
    <h3>{node.label ?? node.nodeId}</h3>
    <p className={css.muted}>{node.toolName} · {t('attempt', { attempt: node.attempt })}</p>
    {node.diagnostic && <p>{node.diagnostic}</p>}
    {evidence && <>
      <h4>{t('facts')}</h4>
      <div className={css.row}>
        {t('source')} {evidence.sources.map(source => <code key={source} className={css.badge}>{source}</code>)}
      </div>
      <pre className={css.json}>{JSON.stringify(evidence.facts, null, 2)}</pre>
      {evidence.artifacts.length > 0 && <details>
        <summary>{t('artifactEvidence')}</summary>
        <pre className={css.json}>{JSON.stringify(evidence.artifacts, null, 2)}</pre>
      </details>}
      {evidence.receipts.length > 0 && <details>
        <summary>{t('receiptEvidence')}</summary>
        <pre className={css.json}>{JSON.stringify(evidence.receipts, null, 2)}</pre>
      </details>}
    </>}
    {artifacts.length > 0 && <>
      <h4>{t('artifacts')}</h4>
      <ul className={css.stack}>
        {artifacts.map(artifact => <li key={artifact.artifactId} className={css.artifact}>
          <code>{artifact.artifactPath}</code>
          <div className={css.row}>
            <span className={css.badge}>{t(artifact.publicationState)}</span>
            <code title={artifact.sha256}>SHA-256 {shortDigest(artifact.sha256)}</code>
          </div>
          <Button size="sm" variant="outline" disabled={!openArtifact || artifact.publicationState === 'intent_recorded' || artifact.publicationState === 'rolled_back'}
            onClick={() => { openArtifact?.(artifact) }}>{t('jump')}</Button>
        </li>)}
      </ul>
    </>}
  </section>
}

function RunNodes({ run, disabled, execute, openArtifact, t }: {
  run: WorkflowRunSnapshotView
  disabled: boolean
  execute: (command: WorkflowCommand) => void
  openArtifact: ((artifact: WorkflowArtifactView) => void) | undefined
  t: Translate
}) {
  const [nodeId, setNodeId] = useState<WorkflowNodeId>()
  const selected = run.nodes.find(node => node.nodeId === nodeId)
  return <>
    {run.nodes.length > 0 && <section className={css.card} aria-label={t('nodes')}>
      <h3>{t('nodes')}</h3>
      <ol className={css.stack}>
        {run.nodes.map((node) => {
          const state = nodeStates.find(state => state === node.state)
          const command: WorkflowCommand = { kind: 'node', nodeId: node.nodeId }
          const label = node.label ?? node.nodeId
          const progress = node.fanOutProgress
          return <li key={node.nodeId} className={css.node}>
            <div className={css.row}>
              <Button size="sm" variant="ghost" className={css.nodeName} aria-pressed={selected === node}
                onClick={() => { setNodeId(node.nodeId) }}>{label}</Button>
              <Button size="sm" variant="outline" aria-label={t('nodeAction', { node: label })}
                disabled={disabled || !canSubmit(run, command)} onClick={() => { execute(command) }}>{t('runNode')}</Button>
            </div>
            <div className={css.row}>
              <span className={css.badge}>{state === undefined ? node.state : t(state)}</span>
              {node.dirty && <span className={`${css.badge} ${css.attention}`}>{t('dirty')}</span>}
              <span className={css.badge}>{t(node.verified ? 'verified' : 'unverified')}</span>
              {progress && <span className={css.muted}>{t('samples', { completed: progress.completed, total: progress.total })}</span>}
            </div>
            {node.dirty && node.invalidationReasons?.map(reason => <p key={reason} className={css.muted}>{reason}</p>)}
          </li>
        })}
      </ol>
    </section>}
    {selected && <NodeInspector key={selected.nodeId} node={selected}
      artifacts={run.artifacts.filter(artifact => artifact.nodeId === selected.nodeId)} openArtifact={openArtifact} t={t} />}
  </>
}

/**
 * Render the selected run and expose explicit, state-gated operator controls.
 * @param props - The tab framework and Session-bound Workflow view.
 * @returns The Workflow tab body.
 */
export function WorkflowPane({
  useTabInfo, useWorkflow, refresh, selectRun, execute, openArtifact, openCanvas, validateDraft, saveDraft, t,
}: WorkflowPaneProps) {
  const { tab: { actions, kind, navigation } } = useTabInfo()
  const isCanvas = kind === 'workflow-canvas'
  const params = navigation.params
  const canvasRunId = isCanvas && params && 'workflowRunId' in params ? params.workflowRunId : undefined
  useEffect(() => actions.bindCommands({ refresh }), [actions, refresh])
  const { run, runId, runs, hardware, busy, readFailure, actionFailure } = useWorkflow(state => state)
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
      {active?.workflow && <WorkflowCanvas key={active.runId} run={active} workflow={active.workflow} t={t}
        disabled={disabled} validateDraft={validateDraft} saveDraft={saveDraft} refresh={refresh}
        execute={(command) => { void execute(active, command) }}
        renderApproval={blocked => <Approval t={t} run={active} disabled={blocked || !canSubmit(active, { kind: 'approve' })}
          approve={() => { void execute(active, { kind: 'approve' }) }} />}
        renderEvidence={(nodeId) => {
          const node = active.nodes.find(entry => entry.nodeId === nodeId)
          return node && <NodeInspector node={node} t={t} artifacts={active.artifacts.filter(artifact => artifact.nodeId === nodeId)}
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
      {run && <div className={css.row}>
        <span className={`${css.badge} ${run.state === 'quarantined' ? css.attention : ''}`}>{t(run.queued ? 'queued' : run.state)}</span>
        <span>{t('revision', { revision: run.revision })}</span>
        <span>{t('leaseGeneration', { generation: run.leaseGeneration })}</span>
      </div>}
      {run && (run.approvedBy || run.approvedAt) && <p className={css.muted}>
        {run.approvedBy && t('approvedBy', { name: run.approvedBy })}
        {run.approvedAt && <> <time dateTime={run.approvedAt}>{run.approvedAt}</time></>}
      </p>}
    </header>
    {readFailure && <FailureNotice t={t} failure={readFailure} read />}
    {actionFailure && <FailureNotice t={t} failure={actionFailure} />}
    {navigationFailed && <p className={css.alert} role="alert">{t('navigationFailed')}</p>}
    {busy && !runs && <p className={css.muted} role="status">{t('loading')}</p>}
    {runs?.length === 0 && <p className={css.muted}>{t('empty')}</p>}
    {hardware && <Hardware status={hardware} t={t} />}
    {run && <>
      {run.state === 'awaiting_approval' && <Approval key={run.runId} run={run} t={t}
        disabled={disabled || !canSubmit(run, { kind: 'approve' })}
        approve={() => { void execute(run, { kind: 'approve' }) }} />}
      <div className={css.row}>
        {commandKinds.map(kind => <Button key={kind} size="sm" variant={kind === 'run' ? 'primary' : 'outline'}
          disabled={disabled || !canSubmit(run, { kind })} onClick={() => { void execute(run, { kind }) }}>{t(kind)}</Button>)}
        {openCanvas && <Button size="sm" variant="outline"
          onClick={() => { void navigate(() => openCanvas(run.runId)) }}>{t('canvas')}</Button>}
      </div>
      <RunNodes key={run.runId} run={run} disabled={disabled} execute={(command) => { void execute(run, command) }}
        openArtifact={openArtifact && ((artifact) => { void navigate(() => openArtifact(artifact)) })} t={t} />
    </>}
  </section>
}
