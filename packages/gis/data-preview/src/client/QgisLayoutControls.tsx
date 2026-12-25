/** Inspect and fine-tune print layouts in a compact Studio sidebar. */
import { useEffect, useState } from 'react'
import type { QgisLayoutChanges, QgisLayoutItem, QgisProject, QgisProjectResult } from '../qgis-project.ts'
import { projectGuard, QgisExtentFields, readQgisExtent, type ChangeQgisProject, type RequestQgisProject } from './QgisProjectControls.tsx'
import type { GisKey } from './locales.ts'
import css from './GisPreview.module.css'

const numericFields = {
  xMm: { labelKey: 'qgisX', min: -10000, max: 10000 },
  yMm: { labelKey: 'qgisY', min: -10000, max: 10000 },
  widthMm: { labelKey: 'qgisWidth', min: 0.1, max: 10000 },
  heightMm: { labelKey: 'qgisHeight', min: 0.1, max: 10000 },
  rotation: { labelKey: 'qgisRotation', min: -360, max: 360 },
  fontSize: { labelKey: 'qgisFontSize', min: 1, max: 144 },
  scale: { labelKey: 'qgisScale', min: 1, max: 1e9 },
} as const
type NumericField = keyof typeof numericFields

const geometryFields = ['xMm', 'yMm', 'widthMm', 'heightMm', 'rotation'] as const

function itemLabelKey(kind: QgisLayoutItem['kind']): GisKey {
  switch (kind) {
    case 'label': return 'qgisLabelItem'
    case 'map': return 'qgisMapItem'
    case 'legend': return 'legend'
    case 'scalebar': return 'qgisScalebarItem'
    case 'other': return 'qgisOtherItem'
  }
}

function layoutChanges(item: QgisLayoutItem, values: FormData): QgisLayoutChanges | null {
  const changes: QgisLayoutChanges = {}
  const updateNumber = (field: NumericField, original: number) => {
    const value = values.get(field)
    if (value === null) return true
    const next = typeof value === 'string' && value.trim() ? Number(value) : NaN
    if (next === original) return true
    const { min, max } = numericFields[field]
    if (!Number.isFinite(next) || next < min || next > max) return false
    changes[field] = next
    return true
  }
  if (!geometryFields.every(field => updateNumber(field, item[field]))) return null
  const visible = values.has('visible')
  if (visible !== item.visible) changes.visible = visible
  if (item.kind === 'label') {
    if (!updateNumber('fontSize', item.fontSize)) return null
    const text = values.get('text')
    if (typeof text === 'string' && text !== item.text) changes.text = text
  }
  if (item.kind === 'map') {
    if (!updateNumber('scale', item.scale)) return null
    if (values.has('qgisWest')) {
      const extent = readQgisExtent(values)
      if (!extent) return null
      if (extent.some((value, index) => value !== item.extent[index])) changes.extent = extent
    }
  }
  if (item.kind === 'legend' || item.kind === 'scalebar') {
    const title = values.get('title')
    if (typeof title === 'string' && title !== item.title) changes.title = title
  }
  return changes
}

interface LayoutFormProps {
  item: QgisLayoutItem
  disabled: boolean
  apply: (changes: QgisLayoutChanges) => Promise<QgisProjectResult | undefined>
  t: (key: GisKey) => string
}

function LayoutForm({ item, disabled, apply, t }: LayoutFormProps) {
  const [mapMode, setMapMode] = useState<'extent' | 'scale'>('scale')
  const [error, setError] = useState(false)
  const numberInput = (field: NumericField, initial: number) => {
    const { labelKey, min, max } = numericFields[field]
    return <label key={field} className={css.fieldLabel}>{t(labelKey)}
      <input type="number" step="any" name={field} defaultValue={initial} min={min} max={max} className={css.input} />
    </label>
  }
  return <form noValidate onSubmit={(event) => {
    event.preventDefault()
    const changes = layoutChanges(item, new FormData(event.currentTarget))
    if (!changes || !Object.keys(changes).length) {
      setError(true)
      return
    }
    void apply(changes).then((reply) => {
      setError(reply?.ok === false && reply.code === 'INVALID_INPUT')
    })
  }}>
    <fieldset disabled={disabled} className={css.qgisFields}>
      {geometryFields.map(field => numberInput(field, item[field]))}
      <label className={css.fieldLabel}>
        <input type="checkbox" name="visible" defaultChecked={item.visible} /> {t('qgisVisible')}
      </label>
      {item.kind === 'label' && <>
        <label className={css.fieldLabel}>{t('qgisLabelText')}
          <textarea className={css.input} name="text" rows={2} maxLength={2048} defaultValue={item.text} />
        </label>
        {numberInput('fontSize', item.fontSize)}
      </>}
      {item.kind === 'map' && <>
        <label className={css.fieldLabel}>{t('qgisMapAdjustment')}
          <select className={css.select} value={mapMode} onChange={(event) => {
            setMapMode(event.currentTarget.value === 'extent' ? 'extent' : 'scale')
          }}>
            <option value="scale">{t('qgisScale')}</option>
            <option value="extent">{t('qgisExtent')}</option>
          </select>
        </label>
        {mapMode === 'extent' ? <QgisExtentFields extent={item.extent} t={t} /> : numberInput('scale', item.scale)}
      </>}
      {(item.kind === 'legend' || item.kind === 'scalebar') && <label className={css.fieldLabel}>{t('qgisItemTitle')}
        <input className={css.input} type="text" name="title" maxLength={256} defaultValue={item.title} />
      </label>}
      <button type="submit" className={css.btn}>{t('qgisApplyLayout')}</button>
    </fieldset>
    {error && <div role="alert" className={css.alert}>{t('qgisInvalidLayout')}</div>}
  </form>
}

interface LayoutControlsProps {
  project: QgisProject
  disabled: boolean
  signal: AbortSignal
  request: RequestQgisProject
  change: ChangeQgisProject
  t: (key: GisKey) => string
}

type LayoutReply = Extract<QgisProjectResult, { ok: true; kind: 'layout' }>

/** @param props - Current project, live request callbacks and sidebar lifetime.
 * @returns Lazy layout inspection, render and per-item controls.
 */
export function QgisLayoutControls({ project, disabled, signal, request, change, t }: LayoutControlsProps) {
  const [expanded, setExpanded] = useState(false)
  const [layoutChoice, setLayout] = useState('')
  const [itemChoice, setItem] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [layout, setLayoutResult] = useState<{ layoutId: string; revision: number; data: LayoutReply }>()
  const [failed, setFailed] = useState(false)
  const layoutId = project.layouts.find(item => item.layoutId === layoutChoice)?.layoutId ?? project.layouts[0]?.layoutId
  const { projectId, leaseGeneration, projectRevision } = project

  useEffect(() => {
    if (!expanded || !layoutId || disabled) return
    const controller = new AbortController()
    const lifetime = AbortSignal.any([signal, controller.signal])
    setFailed(false)
    void request({ action: 'inspect_layout', layoutId, guard: { projectId, leaseGeneration, projectRevision } }, lifetime).then((reply) => {
      if (lifetime.aborted) return
      if (reply.ok && reply.kind === 'layout') setLayoutResult({ layoutId, revision: projectRevision, data: reply })
      else setFailed(true)
    }).catch(() => { if (!lifetime.aborted) setFailed(true) })
    return () => { controller.abort() }
  }, [attempt, disabled, expanded, layoutId, leaseGeneration, projectId, projectRevision, request, signal])

  if (!layoutId) return null
  const display = layout?.layoutId === layoutId ? layout : undefined
  const items = display?.data.items ?? []
  const item = items.find(value => value.itemId === itemChoice) ?? items[0]
  const current = display?.revision === projectRevision && !failed
  return <details className={css.card} onToggle={(event) => { setExpanded(event.currentTarget.open) }}>
    <summary>{t('qgisPrintLayouts')}</summary>
    {expanded && <div className={css.body} aria-busy={!disabled && !current && !failed}>
      <div className={css.controlRow}>
        <label className={css.fieldLabel}>{t('qgisLayout')}
          <select className={css.select} value={layoutId} disabled={disabled} onChange={(event) => {
            setLayout(event.currentTarget.value)
            setItem('')
          }}>
            {project.layouts.map(value => <option key={value.layoutId} value={value.layoutId}>{value.name || value.layoutId}</option>)}
          </select>
        </label>
        {item && <label className={css.fieldLabel}>{t('qgisLayoutItem')}
          <select className={css.select} value={item.itemId} disabled={disabled || !current}
            onChange={(event) => { setItem(event.currentTarget.value) }}>
            {items.map((value, index) =>
              <option key={value.itemId} value={value.itemId}>{value.name || `${t(itemLabelKey(value.kind))} ${index + 1}`}</option>)}
          </select>
        </label>}
      </div>
      {display?.data.png && <img className={css.qgisLayoutPreview} alt={t('qgisLayoutPreview')}
        src={'data:image/png;base64,' + display.data.png} />}
      {(failed || (current && !display.data.png)) && <div role="alert" className={css.alert}>
        {t(failed ? 'qgisLayoutFailed' : 'qgisLayoutPreviewFailed')}
        <button type="button" className={css.btn} disabled={disabled} onClick={() => { setAttempt(value => value + 1) }}>{t('retry')}</button>
      </div>}
      {current && !item && <span className={css.muted}>{t('qgisLayoutEmpty')}</span>}
      {item && <LayoutForm key={`${item.itemId}:${display?.revision}`} item={item}
        disabled={disabled || !current || project.draftRecovery.available} t={t}
        apply={changes => change({
          action: 'update_layout_item', layoutId, itemId: item.itemId, changes, guard: projectGuard(project),
        })} />}
    </div>}
  </details>
}
