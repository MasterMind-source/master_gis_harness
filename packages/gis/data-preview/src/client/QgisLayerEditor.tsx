/** Local style and subset drafts for a single Studio layer. */
import { useId, useState } from 'react'
import {
  qgisMethods, qgisRamps, type QgisAttributePage, type QgisClassification, type QgisFilterEdit,
  type QgisInteractionError, type QgisInteractionResult, type QgisLayer, type QgisStyleEdit,
} from '../qgis-interaction.ts'
import type { GisKey } from './locales.ts'
import css from './GisPreview.module.css'

type Method = typeof qgisMethods[number]
type Ramp = typeof qgisRamps[number]
type Kind = QgisClassification['kind']
type ApplyLayerEdit = (edit: QgisStyleEdit | QgisFilterEdit) => Promise<QgisInteractionResult | undefined>

const methodLabel: Record<Method, GisKey> = {
  equal_interval: 'qgisEqualInterval', quantile: 'qgisQuantile', jenks: 'qgisJenks', pretty: 'qgisPretty',
}
const rampLabel: Record<Ramp, GisKey> = {
  viridis: 'qgisViridis', magma: 'qgisMagma', plasma: 'qgisPlasma', spectral: 'qgisSpectral', blues: 'qgisBlues',
  reds: 'qgisReds', greens: 'qgisGreens', rdylgn: 'qgisRedYellowGreen', terrain: 'qgisTerrain',
}

interface EditorProps {
  layer: QgisLayer
  disabled: boolean
  apply: ApplyLayerEdit
  t: (key: GisKey) => string
}

/** @param props - Active layer, attribute fields and style command callback.
 * @returns Compact controls for changes to the current renderer.
 */
export function QgisStyleEditor({ layer, columns, disabled, apply, t }: EditorProps & {
  columns: QgisAttributePage['columns']
}) {
  const [ramp, setRamp] = useState<Ramp | ''>('')
  const [rampEdited, setRampEdited] = useState(false)
  const [kind, setKind] = useState<Kind | ''>('')
  const [classificationEdited, setClassificationEdited] = useState(false)
  const [field, setField] = useState('')
  const [band, setBand] = useState('')
  const [method, setMethod] = useState<Method>('equal_interval')
  const [classes, setClasses] = useState(5)
  const [opacity, setOpacity] = useState(100)
  const [opacityEdited, setOpacityEdited] = useState(false)
  const [error, setError] = useState<QgisInteractionError | null>(null)
  const vector = layer.kind === 'vector'
  const needsField = vector && (kind === 'categorized' || kind === 'graduated')
  const changeClassification = Boolean(kind && classificationEdited)
  const colorRamp = (rampEdited || changeClassification) && ramp
  const submit = async () => {
    const source = vector ? (field ? { field } : {}) : (band ? { band: Number(band) } : {})
    let classification: QgisClassification | undefined
    if (kind === 'single') classification = vector || !band ? { kind } : { kind, band: Number(band) }
    if (kind === 'categorized') classification = { kind, ...source }
    if (kind === 'graduated') classification = { kind, ...source, method, classes }
    const reply = await apply({
      action: 'set_layer_style', layerId: layer.layerId,
      ...(colorRamp ? { colorRamp } : {}),
      ...(classification && changeClassification ? { classification } : {}),
      ...(opacityEdited ? { opacity: opacity / 100 } : {}),
    })
    if (!reply) return
    setError(reply.ok ? null : reply.code)
    if (reply.ok && reply.result.action === 'set_layer_style') {
      setRampEdited(false)
      setClassificationEdited(false)
      setOpacity(Math.round(reply.result.opacity * 100))
      setOpacityEdited(false)
    }
  }
  return <details className={css.card}>
    <summary>{t('qgisLayerStyle')}</summary>
    <form onSubmit={(event) => { event.preventDefault(); void submit() }}>
      <fieldset className={css.qgisFields} disabled={disabled}>
        <label className={css.fieldLabel}>{t('qgisRamp')}
          <select className={css.select} value={ramp} onChange={(event) => {
            setRamp(event.currentTarget.value as Ramp | '')
            setRampEdited(true)
          }}>
            <option value="">{t('qgisKeepCurrent')}</option>
            {qgisRamps.map(value => <option key={value} value={value}>{t(rampLabel[value])}</option>)}
          </select>
        </label>
        <label className={css.fieldLabel}>{t('qgisClassification')}
          <select className={css.select} value={kind} onChange={(event) => {
            setKind(event.currentTarget.value as Kind | '')
            setClassificationEdited(true)
          }}>
            <option value="">{t('qgisKeepCurrent')}</option>
            <option value="single">{t('qgisSingle')}</option>
            <option value="categorized">{t('qgisCategorized')}</option>
            <option value="graduated">{t('qgisGraduated')}</option>
          </select>
        </label>
        {needsField && <label className={css.fieldLabel}>{t('qgisField')}
          <select className={css.select} required value={field} onChange={(event) => {
            setField(event.currentTarget.value)
            setClassificationEdited(true)
          }}>
            <option value="">{t('qgisChooseField')}</option>
            {columns.map(column => <option key={column.name} value={column.name}>{column.name}</option>)}
          </select>
        </label>}
        {!vector && kind && <label className={css.fieldLabel}>{t('band')}
          <input className={css.input} type="number" min={1} max={1024} value={band} placeholder={t('qgisKeepCurrent')}
            onChange={(event) => { setBand(event.currentTarget.value); setClassificationEdited(true) }} />
        </label>}
        {kind === 'graduated' && <>
          <label className={css.fieldLabel}>{t('qgisMethod')}
            <select className={css.select} value={method} onChange={(event) => {
              setMethod(event.currentTarget.value as Method)
              setClassificationEdited(true)
            }}>
              {qgisMethods.map(value => <option key={value} value={value}>{t(methodLabel[value])}</option>)}
            </select>
          </label>
          <label className={css.fieldLabel}>{t('qgisClasses')}
            <input className={css.input} type="number" min={2} max={12} required value={Number.isNaN(classes) ? '' : classes}
              onChange={(event) => { setClasses(event.currentTarget.valueAsNumber); setClassificationEdited(true) }} />
          </label>
        </>}
        <div className={css.controlRow}>
          <label className={css.fieldLabel}>
            {t('opacity')}
            <input type="range" min={0} max={100} value={opacity} aria-valuetext={`${opacity}%`}
              onChange={(event) => { setOpacity(event.currentTarget.valueAsNumber); setOpacityEdited(true) }} />
          </label>
          <output>{opacity}%</output>
        </div>
        <button type="submit" className={css.btn} disabled={(!colorRamp && !changeClassification && !opacityEdited)
          || (needsField && !field)}>
          {t('qgisApplyStyle')}
        </button>
      </fieldset>
    </form>
    {error === 'INVALID_INPUT' && <div role="alert" className={css.alert}>{t('qgisInvalidStyle')}</div>}
    {error === 'DRAFT_PENDING' && <div role="alert" className={css.alert}>{t('qgisDraftPending')}</div>}
  </details>
}

/** @param props - Active vector layer, current count and subset command callback.
 * @returns A filter expression form with the last accepted count and inline validation.
 */
export function QgisFilterBar({ layer, matchedCount, disabled, apply, t }: EditorProps & {
  matchedCount: number | undefined
}) {
  const id = useId()
  const [expression, setExpression] = useState('')
  const [error, setError] = useState<QgisInteractionError | null>(null)
  const submit = async (value: string | null) => {
    const reply = await apply({ action: 'set_layer_filter', layerId: layer.layerId, expression: value })
    if (!reply) return
    setError(reply.ok ? null : reply.code)
    if (reply.ok && reply.result.action === 'set_layer_filter') setExpression(reply.result.expression ?? '')
  }
  const invalid = error === 'INVALID_INPUT' || error === 'INVALID_EXPRESSION'
  return <form className={css.card} onSubmit={(event) => { event.preventDefault(); void submit(expression.trim()) }}>
    <label htmlFor={id}>{t('qgisSubset')}</label>
    <input id={id} className={css.input} value={expression} maxLength={2048} disabled={disabled}
      aria-invalid={invalid} aria-describedby={invalid ? id + '-error' : undefined}
      onChange={(event) => { setExpression(event.currentTarget.value); setError(null) }} />
    <div className={css.controlRow}>
      <button type="submit" className={css.btn} disabled={disabled || !expression.trim()}>{t('qgisApplyFilter')}</button>
      <button type="button" className={css.btn} disabled={disabled} onClick={() => { void submit(null) }}>{t('qgisClearFilter')}</button>
      {matchedCount !== undefined && <output>{t('qgisMatched')} {matchedCount}</output>}
    </div>
    {invalid && <div id={id + '-error'} role="alert" className={css.alert}>
      {t('qgisInvalidExpression')} <code>{error}</code>
    </div>}
    {error === 'DRAFT_PENDING' && <div role="alert" className={css.alert}>{t('qgisDraftPending')}</div>}
  </form>
}
