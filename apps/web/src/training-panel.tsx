/** Read-only training view inside the GIS workbench pane. */
import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { metricFields, readExperiment, snapshot, type Metric, type Snapshot } from './training-data.ts'
import './training-panel.css'

const en = {
  title: 'Training monitor', open: 'Open experiment', choose: 'Select files', epoch: 'Epoch', loss: 'Loss',
  empty: 'Select an experiment folder or open metrics.jsonl with optional sample.png and sample.json.',
  error: 'Cannot refresh. Check the files and read permission.', sample: 'Validation sample',
  truth: 'Labels', predicted: 'Predictions', live: 'Live', file: 'Snapshot', waiting: 'Waiting for the first epoch',
  precision: 'Precision', recall: 'Recall', pixelAccuracy: 'Pixel accuracy', foreground: 'Foreground fraction',
  falseAlarm: 'False alarm rate', unchanged: 'No-change fraction', boxLoss: 'Box loss', clsLoss: 'Classification loss',
  dflLoss: 'Distribution focal loss', valLoss: 'Validation loss', valRmse: 'Validation RMSE', valUbrmse: 'Validation ubRMSE',
}
type Copy = typeof en
const zh: Copy = {
  title: '训练监控', open: '打开实验目录', choose: '选择文件', epoch: '轮次', loss: '损失',
  empty: '选择实验目录，或打开 metrics.jsonl。可同时选择 sample.png 和 sample.json。',
  error: '刷新失败，请检查文件和读取权限。', sample: '验证集抽样',
  truth: '标注', predicted: '预测', live: '实时', file: '快照', waiting: '等待首轮数据',
  precision: '精确率', recall: '召回率', pixelAccuracy: '像元准确率', foreground: '前景占比',
  falseAlarm: '误报率', unchanged: '未变化占比', boxLoss: '边界框损失', clsLoss: '分类损失',
  dflLoss: '分布焦点损失', valLoss: '验证损失', valRmse: '验证 RMSE', valUbrmse: '验证 ubRMSE',
}

function Chart({ points, field, label }: { points: Snapshot['points']; field: Metric; label: string }) {
  const first = points[0]
  const last = points.at(-1)
  const latest = last?.[field]
  if (!first || !last || latest === undefined) return null
  const start = first.epoch
  const min = field === 'r2' ? points.reduce((a, p) => Math.min(a, p.r2 ?? 0), 0) : 0
  const max = field === 'mAP' || field === 'r2' ? 1 : points.reduce((a, p) => Math.max(a, p[field] ?? 0), 0) || 1
  const step = Math.ceil(points.length / 500)
  const visible = points.filter((_, i) => i % step === 0 || i === points.length - 1)
  const xy = visible.flatMap((p) => {
    const value = p[field]
    return value === undefined ? [] : [[4 + (p.epoch - start) / (last.epoch - start || 1) * 312, 74 - (value - min) / (max - min) * 68]]
  })
  const end = xy.at(-1)
  if (!end) return null
  return <div className={'gis-chart gis-' + field}>
    <div className="gis-training-row"><span>{label}</span><strong>{latest.toFixed(3)}</strong></div>
    <svg role="img" aria-label={label} viewBox="0 0 320 80" preserveAspectRatio="none">
      <path d="M4 6H316 M4 40H316 M4 74H316" stroke="currentColor" opacity=".2" strokeDasharray="3 3" />
      <polyline points={xy.map(pair => pair.join(',')).join(' ')} stroke="currentColor" strokeWidth="2.2"
        fill="none" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
      <circle cx={end[0]} cy={end[1]} r="3.5" fill="currentColor" />
    </svg>
    <div className="gis-training-row gis-axis"><span>{start}</span><span>{last.epoch}</span></div>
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
function Experiment({ t }: { t: Copy }) {
  const picker = (window as Window & { showDirectoryPicker?: Picker }).showDirectoryPicker
  const input = useRef<HTMLInputElement>(null)
  const [directory, setDirectory] = useState<FileSystemDirectoryHandle>()
  const [data, setData] = useState<Snapshot>()
  const [failed, setFailed] = useState(false)
  const version = useRef(0)
  useEffect(() => {
    if (!directory) return
    const current = ++version.current
    let timer: number | undefined
    async function refresh(handle: FileSystemDirectoryHandle) {
      try {
        const result = await readExperiment(handle)
        if (version.current !== current) return
        setData(result)
        setFailed(false)
      } catch (_error) {
        if (version.current === current) setFailed(true)
      }
      if (version.current === current) timer = window.setTimeout(() => void refresh(handle), 2000)
    }
    void refresh(directory)
    return () => { ++version.current; clearTimeout(timer) }
  }, [directory])
  const open = async () => {
    if (!picker) return
    try {
      const handle = await picker.call(window, { mode: 'read' })
      setData(undefined)
      setDirectory(handle)
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) setFailed(true)
    }
  }
  const load = async (files: File[]) => {
    const current = ++version.current
    try {
      const value = await snapshot(files)
      if (version.current !== current) return
      setDirectory(undefined)
      setData(value)
      setFailed(false)
    } catch (_error) {
      if (version.current === current) {
        setDirectory(undefined)
        setFailed(true)
      }
    }
  }
  const last = data?.points.at(-1)
  const labels: Record<Metric, string> = { loss: t.loss, mAP: 'mAP', mAP50: 'mAP50', mAP50_95: 'mAP50–95',
    box_loss: t.boxLoss, cls_loss: t.clsLoss, dfl_loss: t.dflLoss, precision: t.precision, recall: t.recall,
    miou: 'mIoU', dice: 'Dice', f1: 'F1', iou: 'IoU', pixel_accuracy: t.pixelAccuracy, foreground_fraction: t.foreground,
    false_alarm_rate: t.falseAlarm, no_change_fraction: t.unchanged, r2: 'R²', val_loss: t.valLoss, val_rmse: t.valRmse,
    val_ubrmse: t.valUbrmse, rmse: 'RMSE', mae: 'MAE', l1: 'L1', mse: 'MSE', huber: 'Huber' }
  return <>
    <div className="gis-training-row">
      {picker && <button type="button" onClick={() => void open()}>{t.open}</button>}
      <button type="button" onClick={() => input.current?.click()}>{t.choose}</button>
      <input ref={input} hidden type="file" multiple accept=".jsonl,.json,.png" onChange={(event) => {
        const files = Array.from(event.target.files ?? [])
        event.target.value = ''
        if (files.length) void load(files)
      }}/>
    </div>
    {failed && <div role="alert">{t.error}</div>}
    {!data && !failed && <div>{t.empty}</div>}
    {data && (last ? <>
      <div className="gis-training-row">
        <strong>{t.epoch} {last.epoch}</strong>
        {!failed && <span className="gis-read-mode">{directory ? t.live : t.file}</span>}
      </div>
      {metricFields.filter(field => last[field] !== undefined && (field !== 'mAP' || last.mAP50_95 === undefined))
        .map(field => <Chart key={field} points={data.points} field={field} label={labels[field]}/>)}
    </> : t.waiting)}
    {data?.sample && <Overlay sample={data.sample} t={t}/>}
  </>
}

function Panel() {
  const [expanded, setExpanded] = useState(false)
  const t = (document.documentElement.lang || navigator.language).startsWith('zh') ? zh : en
  return <section className="gis-training">
    <button className="gis-training-heading" type="button" aria-expanded={expanded} onClick={() => { setExpanded(!expanded) }}>
      <span>{t.title}</span><span aria-hidden="true">{expanded ? '−' : '+'}</span>
    </button>
    {expanded && <Experiment t={t}/>}
  </section>
}

/** Attach one disclosure to the active GIS preview. Release file handles when its pane closes.
 * @param root - Web shell container.
 * @returns Observer and component disposer.
 */
export function attachTraining(root: HTMLElement): () => void {
  let active: HTMLElement | undefined
  let dispose: (() => void) | undefined
  const sync = () => {
    const pane = Array.from(root.querySelectorAll<HTMLElement>('[data-sidebar-right-open] [data-testid="gis-preview"]'))
      .find(node => !node.closest('[hidden]'))
    if (active === pane) return
    dispose?.()
    dispose = undefined
    active = pane
    if (!pane) return
    const mount = document.createElement('div')
    mount.style.flexShrink = '0'
    pane.insertBefore(mount, pane.querySelector(':scope > header')?.nextSibling ?? null)
    const content = createRoot(mount)
    content.render(<Panel/>)
    dispose = () => { content.unmount(); mount.remove() }
  }
  const observer = new MutationObserver((changes) => {
    if (active && !active.isConnected) {
      sync()
      return
    }
    for (const change of changes) {
      if (change.type === 'attributes') {
        if (change.target instanceof Element && change.target.querySelector('[data-testid="gis-preview"]')) {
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
  observer.observe(root, { subtree: true, childList: true, attributeFilter: ['hidden', 'data-sidebar-right-open'] })
  sync()
  return () => { observer.disconnect(); dispose?.() }
}
