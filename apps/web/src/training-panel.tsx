/** Read-only training view inside the GIS workbench pane. */
import { useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  experimentCurves, readExperiment, snapshot, trainingBounds, TrainingHistory, trainingSetting,
  type Metric, type Snapshot, type TrainingCurve, type TrainingRemote, type TrainingRun,
} from './training-data.ts'
import { en, zh, metricLabels, type Copy } from './locales.ts'
import './training-panel.css'

function Chart({ curve, label }: { curve: TrainingCurve; label: string }) {
  const { points, name, min, max } = curve
  const first = points[0]
  const last = points.at(-1)
  if (!first || !last) return null
  const span = last.step - first.step || 1
  const scale = Math.max(Math.abs(min), Math.abs(max), 1)
  const low = min / scale
  const range = max / scale - low
  const xy = points.map(({ step, value }) => [4 + (step - first.step) / span * 312, 74 - (value / scale - low) / range * 68])
  const end = xy.at(-1)
  if (!end) return null
  return <div className={'gis-chart gis-' + name}>
    <div className="gis-training-row"><span>{label}</span><strong>{last.value.toFixed(3)}</strong></div>
    <svg role="img" aria-label={label} viewBox="0 0 320 80" preserveAspectRatio="none">
      <path d="M4 6H316 M4 40H316 M4 74H316" stroke="currentColor" opacity=".2" strokeDasharray="3 3" />
      <polyline points={xy.map(pair => pair.join(',')).join(' ')} stroke="currentColor" strokeWidth="2.2"
        fill="none" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
      <circle cx={end[0]} cy={end[1]} r="3.5" fill="currentColor" />
    </svg>
    <div className="gis-training-row gis-axis"><span>{first.step}</span><span>{last.step}</span></div>
  </div>
}

function Overlay({ sample, t }: { sample: NonNullable<Snapshot['sample']>; t: Copy }) {
  const [show, setShow] = useState({ truth: true, predicted: true })
  const layers = ['truth', 'predicted'] as const
  return <div className="gis-overlay">
    <div className="gis-training-row">
      <strong>{t.sample}</strong>
      {layers.map(key => <button type="button" key={key} className={'gis-' + key} aria-pressed={show[key]}
        onClick={() => { setShow({ ...show, [key]: !show[key] }) }}>{t[key]} {sample[key].length}</button>)}
    </div>
    <div className="gis-sample">
      <img src={sample.image} alt={t.sample}/>
      <svg viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true">
        {layers.map(layer => show[layer] && <g key={layer} fill="none" stroke={layer === 'truth' ? '#52ffce' : '#ffca52'}>
          {sample[layer].map(([x, y, width, height], i) => <rect key={layer + String(i)} x={x} y={y} width={width}
            height={height} vectorEffect="non-scaling-stroke" strokeWidth="2"
            strokeDasharray={layer === 'truth' ? undefined : '5 3'} />)}
        </g>)}
      </svg>
    </div>
  </div>
}

type Picker = (options: { mode: 'read' }) => Promise<FileSystemDirectoryHandle>
type ManualSource = { kind: 'directory'; handle: FileSystemDirectoryHandle } | { kind: 'files'; files: File[] }
type Setting = keyof typeof trainingBounds
type Settings = Record<Setting, number>

function defaultRun(runs: TrainingRun[]): TrainingRun | undefined {
  return runs.reduce<TrainingRun | undefined>((best, run) => {
    if (!best) return run
    if (run.status !== best.status) return run.status === 'active' ? run : best
    return (run.finishedAt ?? run.startedAt) >= (best.finishedAt ?? best.startedAt) ? run : best
  }, undefined)
}

interface SessionView {
  runs: TrainingRun[]
  metricsMiB?: number
  selected?: TrainingRun | undefined
  latest?: TrainingHistory['latest']
  curves: TrainingCurve[]
  failed: boolean
}

function useSessionTraining(
  remote: TrainingRemote | undefined, sessionId: SessionId | undefined, enabled: boolean, requested: string | undefined,
  { pollSeconds, pointLimit }: Settings,
): SessionView {
  const [view, setView] = useState<SessionView>({ runs: [], curves: [], failed: false })
  const buffer = useRef<{ runId: string; history: TrainingHistory }>()
  useEffect(() => {
    if (!enabled || !remote || !sessionId) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: number | undefined
    async function refresh(api: TrainingRemote, owner: SessionId) {
      try {
        const { runs, metricsMiB } = await api.listTrainingRuns(owner, signal)
        if (signal.aborted) return
        const selected = runs.find(run => run.runId === requested) ?? defaultRun(runs)
        if (selected?.runId !== buffer.current?.runId) {
          buffer.current = selected && { runId: selected.runId, history: new TrainingHistory() }
        }
        const history = buffer.current?.history
        const publish = (failed = false) => {
          setView({ runs, metricsMiB, selected, latest: history?.latest, curves: history?.charts(pointLimit) ?? [], failed })
        }
        if (selected && history) {
          try {
            for (;;) {
              const page = await api.readTrainingMetrics(owner, selected.runId, signal, history.cursor)
              if (signal.aborted) return
              if (!page || (page.more && page.cursor === history.cursor)) throw new Error('Training metrics unavailable')
              history.apply(page)
              if (!page.more) break
            }
          } catch (_error) {
            if (!signal.aborted) publish(true)
            return
          }
        }
        publish()
      } catch (_error) {
        if (!signal.aborted) setView(prior => ({ ...prior, failed: true }))
      } finally {
        if (!signal.aborted) timer = window.setTimeout(() => void refresh(api, owner), pollSeconds * 1000)
      }
    }
    void refresh(remote, sessionId)
    return () => { controller.abort(); clearTimeout(timer) }
  }, [remote, sessionId, enabled, requested, pollSeconds, pointLimit])
  return view
}

function SettingInput({ setting, label, value, disabled, update }: {
  setting: Setting
  label: string
  value: number
  disabled: boolean
  update: (value: number) => void
}) {
  const [draft, setDraft] = useState<string>()
  const { min, max } = trainingBounds[setting]
  return <label className="gis-training-row">
    {label}
    <input type="number" min={min} max={max} step={1} value={draft ?? value} disabled={disabled}
      onChange={(event) => { setDraft(event.currentTarget.value) }}
      onBlur={() => {
        if (draft !== undefined && !disabled) update(trainingSetting(setting, draft === '' ? undefined : Number(draft)))
        setDraft(undefined)
      }}
      onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur() }}/>
  </label>
}

interface Connection {
  remote: TrainingRemote | undefined
  sessionId: SessionId | undefined
}

function Experiment({ t, remote, sessionId, settings, update }: Connection & {
  t: Copy
  settings: Settings
  update: (setting: Setting, value: number) => void
}) {
  const picker = (window as Window & { showDirectoryPicker?: Picker }).showDirectoryPicker
  const input = useRef<HTMLInputElement>(null)
  const pickVersion = useRef(0)
  const [manual, setManual] = useState<ManualSource>()
  const [requested, setRequested] = useState<string>()
  const [data, setData] = useState<Snapshot>()
  const [failed, setFailed] = useState(false)
  const live = useSessionTraining(remote, sessionId, manual === undefined, requested, settings)
  const capacity = live.metricsMiB ?? settings.metricsMiB
  const { pollSeconds, pointLimit } = settings
  const manualPoll = manual?.kind === 'directory' ? pollSeconds : undefined
  useEffect(() => () => { ++pickVersion.current }, [])
  useEffect(() => {
    if (!manual) return
    let disposed = false
    let timer: number | undefined
    async function refresh(source: ManualSource) {
      try {
        const result = await (source.kind === 'directory' ? readExperiment(source.handle, capacity) : snapshot(source.files, capacity))
        if (!disposed) {
          setData(result)
          setFailed(false)
        }
      } catch (_error) {
        if (!disposed) setFailed(true)
      }
      if (!disposed && manualPoll !== undefined) timer = window.setTimeout(() => void refresh(source), manualPoll * 1000)
    }
    void refresh(manual)
    return () => { disposed = true; clearTimeout(timer) }
  }, [manual, capacity, manualPoll])
  const open = async () => {
    if (!picker) return
    const current = ++pickVersion.current
    try {
      const handle = await picker.call(window, { mode: 'read' })
      if (pickVersion.current !== current) return
      setData(undefined)
      setFailed(false)
      setManual({ kind: 'directory', handle })
    } catch (error) {
      if (pickVersion.current === current && !(error instanceof DOMException && error.name === 'AbortError')) setFailed(true)
    }
  }
  const selectRun = (index: string) => {
    if (index === 'local') return
    ++pickVersion.current
    setFailed(false)
    setManual(undefined)
    setRequested(index === 'auto' ? undefined : live.runs[Number(index)]?.runId)
  }
  const manualCurves = useMemo(() => data ? experimentCurves(data.points, pointLimit) : [], [data, pointLimit])
  const visibleRun = requested && live.runs.some(run => run.runId === requested) && live.selected?.runId !== requested
    ? undefined : live.selected
  const curves = manual ? manualCurves : visibleRun ? live.curves : []
  const last = data?.points.at(-1)
  const local = last && ('step' in last ? { unit: 'step' as const, step: last.step } : { unit: 'epoch' as const, step: last.epoch })
  const latest = manual ? local : visibleRun && live.latest
  const mode = manual ? (manual.kind === 'directory' ? t.live : t.file) : visibleRun && t[visibleRun.status]
  const selection = live.runs.findIndex(run => run.runId === (visibleRun?.runId ?? requested))
  const labels = metricLabels(t)
  return <>
    <div className="gis-training-row">
      {picker && <button type="button" onClick={() => void open()}>{t.open}</button>}
      <button type="button" onClick={() => input.current?.click()}>{t.choose}</button>
      <input ref={input} hidden type="file" multiple accept=".jsonl,.json,.png" onChange={(event) => {
        const files = Array.from(event.target.files ?? [])
        event.target.value = ''
        if (files.length) {
          ++pickVersion.current
          setManual({ kind: 'files', files })
        }
      }}/>
    </div>
    {remote && sessionId && <label className="gis-training-row">
      {t.run}
      <select value={manual ? 'local' : selection < 0 ? 'auto' : String(selection)}
        onChange={(event) => { selectRun(event.currentTarget.value) }}>
        <option value="auto">{t.automatic}</option>
        {manual && <option value="local">{t.local}</option>}
        {live.runs.map((run, index) => <option value={String(index)} key={run.runId}>
          {index + 1} · {run.kind.toUpperCase()} · {run.model} · {t[run.status]}
        </option>)}
      </select>
    </label>}
    <details className="gis-training-settings">
      <summary>{t.settings}</summary>
      <SettingInput setting="metricsMiB" label={t.metricsMiB} value={capacity} disabled={live.metricsMiB !== undefined}
        update={(value) => { update('metricsMiB', value) }}/>
      <SettingInput setting="pointLimit" label={t.pointLimit} value={pointLimit} disabled={false}
        update={(value) => { update('pointLimit', value) }}/>
      <SettingInput setting="pollSeconds" label={t.pollSeconds} value={pollSeconds} disabled={false}
        update={(value) => { update('pollSeconds', value) }}/>
    </details>
    {failed && <div role="alert">{t.error}</div>}
    {!manual && live.failed && <div role="alert">{t.sessionError}</div>}
    {latest ? <>
      <div className="gis-training-row">
        <strong>{t[latest.unit]} {latest.step}</strong>
        {mode && !failed && (manual || !live.failed) && <span className="gis-read-mode">{mode}</span>}
      </div>
      {curves.map(curve => <Chart key={curve.name} curve={curve}
        label={latest.unit === 'epoch' && Object.hasOwn(labels, curve.name) ? labels[curve.name as Metric] : curve.name}/>)}
    </> : (manual ? data : visibleRun) ? t.waiting : !failed && (manual || !live.failed) && <div>{t.empty}</div>}
    {manual && data?.sample && <Overlay sample={data.sample} t={t}/>}
  </>
}

function Panel({ remote, sessionId }: Connection) {
  const [expanded, setExpanded] = useState(false)
  const [settings, setSettings] = useState<Settings>({
    metricsMiB: trainingBounds.metricsMiB.default, pointLimit: trainingBounds.pointLimit.default,
    pollSeconds: trainingBounds.pollSeconds.default,
  })
  const t = (document.documentElement.lang || navigator.language).startsWith('zh') ? zh : en
  return <section className="gis-training">
    <button className="gis-training-heading" type="button" aria-expanded={expanded} onClick={() => { setExpanded(!expanded) }}>
      <span>{t.title}</span><span aria-hidden="true">{expanded ? '−' : '+'}</span>
    </button>
    {expanded && <Experiment t={t} remote={remote} sessionId={sessionId} settings={settings}
      update={(setting, value) => { setSettings(prior => ({ ...prior, [setting]: value })) }}/>}
  </section>
}

/** Attach one disclosure to the active GIS preview. Release file handles when its pane closes.
 * @param root - Web shell container.
 * @param remote - Optional authenticated Session reads. Without them the panel uses local selection.
 * @returns Observer and component disposer.
 */
export function attachTraining(root: HTMLElement, remote?: TrainingRemote): () => void {
  let active: HTMLElement | undefined
  let owner: SessionId | undefined
  let dispose: (() => void) | undefined
  const sync = () => {
    const pane = Array.from(root.querySelectorAll<HTMLElement>('[data-sidebar-right-open] [data-testid="gis-preview"]'))
      .find(node => !node.closest('[hidden]'))
    const sessionId = pane?.closest<HTMLElement>('[data-sidebar-right-session]')?.dataset.sidebarRightSession as SessionId | undefined
    if (active === pane && owner === sessionId) return
    dispose?.()
    dispose = undefined
    active = pane
    owner = sessionId
    if (!pane) return
    const mount = document.createElement('div')
    mount.style.flexShrink = '0'
    pane.insertBefore(mount, pane.querySelector(':scope > header')?.nextSibling ?? null)
    const content = createRoot(mount)
    content.render(<Panel remote={remote} sessionId={sessionId}/>)
    dispose = () => { content.unmount(); mount.remove() }
  }
  const observer = new MutationObserver((changes) => {
    if (active && !active.isConnected) {
      sync()
      return
    }
    for (const change of changes) {
      if (change.type === 'attributes') {
        if (change.target instanceof Element && (change.target === active ||
          change.target.querySelector('[data-testid="gis-preview"]'))) {
          sync()
          return
        }
      } else if (!active && Array.from(change.addedNodes).some(node => node instanceof Element &&
        (node.matches('[data-testid="gis-preview"]') || node.querySelector('[data-testid="gis-preview"]')))) {
        sync()
        return
      }
    }
  })
  observer.observe(root, {
    subtree: true, childList: true, attributeFilter: ['hidden', 'data-sidebar-right-open', 'data-sidebar-right-session'],
  })
  sync()
  return () => { observer.disconnect(); dispose?.() }
}
