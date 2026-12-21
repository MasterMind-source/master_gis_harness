/** Session Workflow editor backed by Host compilation and a fenced revision save. */
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { z } from 'zod'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { GisWorkflowV2 } from '@deepseek-ai/dsh-gis-agent-planning/workflow-types'
import type { WorkflowDraftNode } from '@deepseek-ai/dsh-schedule/workflow-types'
import type { WorkflowDiagnosticLocation, WorkflowNodeId, WorkflowPanelController, WorkflowRunSnapshotView } from '../../../workflow-types.ts'
import { CsvDraftPreview, csvDiagnosticKey } from '../CsvDraftPreview.tsx'
import { approvalKeys, canSubmit, invoke, type WorkflowCommand } from '../panel.ts'
import { Graph } from './Graph.tsx'
import { createCanvasStore, type PortAddress } from './store.ts'
import css from './WorkflowCanvas.module.css'

const parameters = z.record(z.string(), z.json())
type Translate = TranslateNS<'sidebarRightWorkflow'>

function DiagnosticLocation({ location, t }: { location: WorkflowDiagnosticLocation; t: Translate }) {
  const { nodeId, file, row, column, field } = location
  const parts = [nodeId, file === undefined ? undefined : t('csvLocationSource', { source: file }),
    row === undefined ? undefined : t('csvLocationRow', { row }),
    column === undefined ? undefined : t('csvLocationColumn', { column }), field].filter(Boolean)
  return parts.length > 0 && <span>{parts.join(' · ')}</span>
}

function Parameters({ node, disabled, t, apply }: {
  node: WorkflowDraftNode
  disabled: boolean
  t: Translate
  apply: (value: WorkflowDraftNode['params']) => void
}) {
  const [text, setText] = useState(() => JSON.stringify(node.params, null, 2))
  const [invalid, setInvalid] = useState(false)
  return <form className={css.inspector} onSubmit={(event) => {
    event.preventDefault()
    let decoded: unknown
    try {
      decoded = JSON.parse(text)
    } catch (_invalidJson) {
      setInvalid(true)
      return
    }
    const parsed = parameters.safeParse(decoded)
    setInvalid(!parsed.success)
    if (parsed.success && JSON.stringify(parsed.data) !== JSON.stringify(node.params)) apply(parsed.data)
  }}>
    <label>
      {t('parameters')}
      <textarea value={text} disabled={disabled} aria-invalid={invalid}
        onChange={(event) => { setText(event.currentTarget.value); setInvalid(false) }} />
    </label>
    {invalid && <p role="alert">{t('invalidParameters')}</p>}
    <Button size="sm" variant="outline" type="submit" disabled={disabled}>{t('applyParameters')}</Button>
  </form>
}

/** @param props - Live snapshot, fenced actions and sidebar evidence renderers.
 * @returns The Workflow canvas and inspector for one mounted run.
 */
export function WorkflowCanvas({ run, workflow, t, disabled, validateDraft, saveDraft, refresh, execute,
  renderApproval, renderEvidence }: {
  run: WorkflowRunSnapshotView
  workflow: GisWorkflowV2
  t: Translate
  disabled: boolean
  validateDraft: WorkflowPanelController['validateDraft']
  saveDraft: WorkflowPanelController['saveDraft']
  refresh: () => void
  execute: (command: WorkflowCommand) => void
  renderApproval: (disabled: boolean) => ReactNode
  renderEvidence: (nodeId: WorkflowNodeId) => ReactNode
}) {
  const [store] = useState(() => createCanvasStore(run, workflow))
  const [saving, setSaving] = useState(false)
  const requestVersion = useRef(0)
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  useEffect(() => { store.sync(run) }, [run, store])
  const { draftBase, savedRevision, preview, diagnostic, selectedNodeId, selectedEdgeId } = state
  const selected = state.workflow.nodes.find(node => node.nodeId === selectedNodeId)
  const nodeId = run.nodes.find(node => node.nodeId === selectedNodeId)?.nodeId
  const stale = draftBase !== null && savedRevision === null &&
    (draftBase.revision !== run.revision || draftBase.leaseGeneration !== run.leaseGeneration)
  const editable = !disabled && !saving && !stale && savedRevision === null && validateDraft !== undefined && saveDraft !== undefined &&
    !run.queued && run.state !== 'cancelled' && run.state !== 'quarantined' && run.state !== 'running'
  const csvDiagnostic = diagnostic && csvDiagnosticKey(diagnostic)

  async function validate() {
    if (!validateDraft) return
    const request = ++requestVersion.current
    const { workflow, run, draftBase, editVersion } = store.getSnapshot()
    const reply = await invoke(() => validateDraft(draftBase ?? run, workflow))
    const current = store.getSnapshot()
    if (request !== requestVersion.current || editVersion !== current.editVersion ||
      run.revision !== current.run.revision || run.leaseGeneration !== current.run.leaseGeneration) return
    if (reply.ok) store.update({ preview: reply.value, ports: reply.value.ports, diagnostic: null })
    else store.update({ preview: null, diagnostic: reply })
  }

  function connect(from: PortAddress, to: PortAddress) {
    if (state.workflow.edges.some(edge => edge.fromNodeId === from.nodeId && edge.fromPort === from.port &&
      edge.toNodeId === to.nodeId && edge.toPort === to.port)) return
    store.connect({ edgeId: `edge-${randomUUID()}`, fromNodeId: from.nodeId, fromPort: from.port,
      toNodeId: to.nodeId, toPort: to.port })
    void validate()
  }

  async function save() {
    if (!saveDraft || !draftBase || !preview || !editable) return
    requestVersion.current++
    setSaving(true)
    const reply = await invoke(() => saveDraft(draftBase, store.getSnapshot().workflow))
    if (reply.ok) store.update({ savedRevision: reply.value, diagnostic: null })
    else store.update({ diagnostic: reply, preview: null })
    setSaving(false)
    refresh()
  }

  const locked = disabled || saving || draftBase !== null
  const command = nodeId === undefined ? undefined : { kind: 'node', nodeId } as const
  return <>
    <div className={css.controls}>
      <Button size="sm" variant="outline" disabled={disabled || saving || stale || validateDraft === undefined}
        onClick={() => { void validate() }}>{t('validateGraph')}</Button>
      <Button size="sm" variant="outline" disabled={!editable || selectedEdgeId === null}
        onClick={() => {
          if (selectedEdgeId === null) return
          store.removeEdge(selectedEdgeId)
          void validate()
        }}>{t('deleteEdge')}</Button>
      {(['run', 'pause', 'resume'] as const).map(kind =>
        <Button key={kind} size="sm" variant="outline" disabled={locked || !canSubmit(run, { kind })}
          onClick={() => { execute({ kind }) }}>{t(kind)}</Button>)}
      <Button size="sm" variant="outline" disabled={locked || command === undefined || !canSubmit(run, command)}
        onClick={() => { if (command) execute(command) }}>{t('runSelected')}</Button>
    </div>
    {!stale && diagnostic && <div role="alert" className={css.inspector}>
      {csvDiagnostic && <span>{t('csvHostIssue')}</span>}
      <span><code>{diagnostic.code}</code> {t(csvDiagnostic ?? 'draftDiagnostic')}
        {diagnostic.diagnostic?.port && <> <code>{diagnostic.diagnostic.port}</code></>}
        {!diagnostic.diagnostic?.location && diagnostic.diagnostic?.path && <> <code>{diagnostic.diagnostic.path}</code></>}
      </span>
      {diagnostic.diagnostic?.location && <DiagnosticLocation location={diagnostic.diagnostic.location} t={t} />}
      {diagnostic.diagnostic?.conflict && <DiagnosticLocation location={diagnostic.diagnostic.conflict} t={t} />}
    </div>}
    {draftBase ? <section aria-label={t('revisionGate')} className={css.inspector}>
      <p role="status">{t('revisionGate')} · {t('revision', { revision: state.workflow.revision })}</p>
      {stale && <p role="alert">{t('STALE_REVISION_OR_LEASE')}</p>}
      {preview && <dl className={css.digests}>
        {approvalKeys.map(key => <div key={key}><dt>{t(key)}</dt><dd><code>{preview[key]}</code></dd></div>)}
      </dl>}
      <div className={css.controls}>
        <Button size="sm" variant="primary" disabled={!editable || preview === null || approvalKeys.every(key => preview[key] === draftBase[key])}
          onClick={() => { void save() }}>{t('saveRevision')}</Button>
        <Button size="sm" variant="outline" disabled={saving || savedRevision !== null}
          onClick={store.discard}>{t('discardDraft')}</Button>
      </div>
    </section> : run.state === 'awaiting_approval' && renderApproval(locked)}
    <Graph store={store} t={t} editable={editable} onConnect={connect} />
    {selected && <Parameters key={`${selected.nodeId}:${state.workflow.revision}:${state.editVersion}`} node={selected}
      t={t} disabled={!editable} apply={(value) => { store.editNode(selected.nodeId, value); void validate() }} />}
    <CsvDraftPreview nodes={state.workflow.nodes} t={t} failure={stale ? null : diagnostic} checked={!stale && preview !== null} />
    {nodeId && renderEvidence(nodeId)}
  </>
}
