/** Schema-driven and JSON editors for the same workflow draft parameters. */
import { useState } from 'react'
import { z } from 'zod'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { WorkflowDraftNode } from '@deepseek-ai/dsh-schedule/workflow-types'
import type { WorkflowParameterField } from '../../../workflow-types.ts'
import css from './WorkflowCanvas.module.css'

const parameterObject = z.record(z.string(), z.json())
type Params = WorkflowDraftNode['params']
type Translate = TranslateNS<'sidebarRightWorkflow'>
type Apply = (params: Params) => boolean
type Choice = NonNullable<WorkflowParameterField['enum']>[number]

function choicesFor(field: WorkflowParameterField) {
  if (field.const !== undefined) return [field.const]
  if (field.enum) return field.enum
  if (field.type === 'boolean') return [true, false]
  if (field.type === 'null') return [null]
}

function Field({ field, value, disabled, t, update }: {
  field: WorkflowParameterField
  value: Params[string] | undefined
  disabled: boolean
  t: Translate
  update: (value: Params[string] | undefined) => void
}) {
  const choices = choicesFor(field)
  const required = field.required && field.default === undefined
  const numeric = field.type === 'number' || field.type === 'integer'
  const optionLabel = (choice: Choice) =>
    typeof choice === 'boolean' ? t(choice ? 'comparisonTrue' : 'comparisonFalse') : JSON.stringify(choice)
  const option = choices?.find(choice => choice === value)
  return <div className={css.parameterField}>
    <label>
      <span>{field.name}</span>
      {choices ? <select defaultValue={option === undefined ? '' : JSON.stringify(option)} disabled={disabled}
        required={required} onChange={(event) => { update(choices.find(choice => JSON.stringify(choice) === event.currentTarget.value)) }}>
        <option value="">{field.default === undefined ? '—' : JSON.stringify(field.default)}</option>
        {choices.map((choice) => {
          const key = JSON.stringify(choice)
          return <option key={key} value={key}>{optionLabel(choice)}</option>
        })}
      </select> : <Input type={numeric ? 'number' : 'text'}
        {...(numeric && { step: field.type === 'integer' ? 1 : 'any' })}
        disabled={disabled} required={required}
        defaultValue={typeof value === 'string' || typeof value === 'number' ? value : ''}
        placeholder={typeof field.default === 'string' ? field.default : JSON.stringify(field.default)}
        onChange={(event) => {
          const input = event.currentTarget
          update(numeric ? (input.value === '' ? undefined : input.valueAsNumber) : input.value)
        }} />}
    </label>
    {field.description && <small>{field.description}</small>}
  </div>
}

function RawParameters({ params, disabled, t, apply, showLabel }: {
  params: Params
  disabled: boolean
  t: Translate
  apply: Apply
  showLabel: boolean
}) {
  const [text, setText] = useState(() => JSON.stringify(params, null, 2))
  const [issue, setIssue] = useState<'invalidParameters' | 'draftDiagnostic' | null>(null)
  return <form className={css.inspector} onSubmit={(event) => {
    event.preventDefault()
    let decoded: unknown
    try {
      decoded = JSON.parse(text)
    } catch (_invalidJson) {
      setIssue('invalidParameters')
      return
    }
    const parsed = parameterObject.safeParse(decoded)
    setIssue(!parsed.success ? 'invalidParameters' : apply(parsed.data) ? null : 'draftDiagnostic')
  }}>
    <label>
      {showLabel && t('parameters')}
      <textarea aria-label={t('parameters')} value={text} disabled={disabled} aria-invalid={issue !== null}
        onChange={(event) => { setText(event.currentTarget.value); setIssue(null) }} />
    </label>
    {issue !== null && <p role="alert">{t(issue)}</p>}
    <Button size="sm" variant="outline" type="submit" disabled={disabled}>{t('applyParameters')}</Button>
  </form>
}

/**
 * Edit declared scalar properties or use the complete JSON document for complex fields.
 * @param props - Current values, projected properties, active locks and shared edit action.
 * @returns Parameter controls for the selected node.
 */
export function Parameters({ params, fields, locked, disabled, t, apply }: {
  params: Params
  fields: readonly WorkflowParameterField[]
  locked: ReadonlySet<string>
  disabled: boolean
  t: Translate
  apply: Apply
}) {
  const scalar = fields.filter(field => choicesFor(field) !== undefined ||
    field.type === 'string' || field.type === 'number' || field.type === 'integer')
  const [draft, setDraft] = useState(params)
  const [refused, setRefused] = useState(false)
  if (scalar.length === 0) return <RawParameters params={params} disabled={disabled} t={t} apply={apply} showLabel />
  return <div className={css.inspector}>
    <form className={css.inspector} onSubmit={(event) => {
      event.preventDefault()
      setRefused(!apply(draft))
    }}>
      {scalar.map(field => <Field key={field.name}
        field={field} value={draft[field.name] === undefined ? field.const : draft[field.name]}
        disabled={disabled || locked.has(field.name)} t={t} update={(value) => {
          setRefused(false)
          setDraft((previous) => {
            const { [field.name]: _old, ...rest } = previous
            return value === undefined ? rest : { ...previous, [field.name]: value }
          })
        }} />)}
      {refused && <p role="alert">{t('draftDiagnostic')}</p>}
      <Button size="sm" variant="outline" type="submit" disabled={disabled}>{t('applyParameters')}</Button>
    </form>
    <details>
      <summary>{t('parameters')}</summary>
      <RawParameters params={params} disabled={disabled} t={t} apply={apply} showLabel={false} />
    </details>
  </div>
}
