/** Typed collection inputs, exact-key joins and workflow-wide output reservations. */
import { isSensitiveWorkflowKey } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { z } from 'zod'
import { canonicalHash, canonicalJson, compare } from './canonical.ts'
import { portName, type WorkflowPortContract } from './workflow-contracts.ts'
import { workflowContentSchema, type WorkflowContent } from './workflow-content.ts'
import { csvRows } from './workflow-csv.ts'
import { portableExtensionPath } from './workflow-extension-store.ts'
import { failWorkflow } from './workflow-ports.ts'
import type { WorkflowDiagnostic, WorkflowNodeV2 } from './workflow-schema.ts'

const name = portName.refine(key => !Object.hasOwn(Object.prototype, key))
const column = z.enum(['string', 'integer', 'year', 'number', 'path', 'resource'])
const declaration = {
  columns: z.record(name, column),
  inputs: z.record(name, name),
}
const table = z.union([
  z.strictObject({ ...declaration, csv: z.string() }),
  z.strictObject({ ...declaration, rows: z.array(z.record(name, z.union([z.string(), z.number(), z.null()]))) }),
])
const manifest = z.strictObject({
  content: z.array(workflowContentSchema).optional(),
  keyFields: z.array(name).min(1),
  sources: z.record(name, table),
  outputs: z.record(name, z.string()).optional(),
})
const outputField = /\{([^{}]*)\}/gu

/** Input node params.batch. Each source maps required input slot names to path or resource columns. */
export type WorkflowBatchManifest = z.infer<typeof manifest>
type Fields = Record<string, string | number>
type Location = NonNullable<WorkflowDiagnostic['conflict']>
type Position = Pick<Location, 'source' | 'row'>

/** A joined sample. The digest covers normalized typed data and bindings, excluding row positions and output names. */
export interface CompiledWorkflowSample {
  readonly itemKey: string
  readonly inputDigest: string
  readonly fields: Readonly<Record<string, Readonly<Fields>>>
  readonly inputs: Readonly<Record<string, string>>
  readonly outputs: Readonly<Record<string, string>>
}

/** Compare well-formed sample keys in Unicode code point order, matching SQLite UTF-8 binary ordering.
 * @param left - First canonical JSON key.
 * @param right - Second canonical JSON key.
 * @returns Negative, zero or positive according to key order.
 */
export function compareWorkflowKeys(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right))
}

/** Samples ordered by canonical JSON key, independent of source and record order. */
export interface CompiledWorkflowBatch {
  readonly keyFields: readonly string[]
  readonly content?: readonly WorkflowContent[]
  readonly slots: Readonly<Record<string, Slot>>
  readonly samples: readonly CompiledWorkflowSample[]
}

/** One reservation per rendered path across all collection inputs of a single compilation. */
export type BatchOutputOwners = Map<string, Location>

type Slot = { readonly source: string; readonly field: string; readonly type: 'path' | 'resource' }

/**
 * Select the same sample field for compilation and dispatch. Operator file maps consume every slot.
 * @param node - Consuming tool.
 * @param port - Reviewed destination port.
 * @param slots - Bindings on the collection feeding the fan-out.
 * @returns Selected slot name, or undefined for a whole JSON map.
 */
export function workflowBatchSlot(
  node: WorkflowNodeV2, port: WorkflowPortContract, slots: CompiledWorkflowBatch['slots'],
): string | undefined {
  const fileMap = node.kind === 'tool' && node.toolName === 'gis_extension_run_operator' && port.name === 'inputs'
  const names = Object.keys(slots)
  const name = fileMap ? undefined : Object.hasOwn(slots, port.name) ? port.name : names.length === 1 ? names[0] : undefined
  if (name === undefined && port.dataType !== 'json') failWorkflow(node, 'MISSING_REQUIRED_INPUT', { port: port.name })
  const resource = port.dataType === 'resource' || port.dataType.startsWith('registered-')
    || port.dataType.endsWith('-id') || port.dataType === 'dataset-reference' || port.dataType === 'receipt-ref'
  for (const key of name === undefined ? names : [name]) {
    const slot = slots[key]
    if (slot && slot.type !== (resource ? 'resource' : 'path')) {
      failWorkflow(node, 'TYPE_MISMATCH', { port: port.name, source: slot.source, path: slot.field })
    }
  }
  return name
}

type Joined = {
  location: Location
  fields: Record<string, Fields>
  inputs: Record<string, string>
}

function relativePath(path: string) {
  return portableExtensionPath(path) && !/[<>|"?*]/u.test(path) && path.split('/').every(part => part === part.trim())
}

function typedValue(node: WorkflowNodeV2, position: Position, path: string, type: z.infer<typeof column>, raw: unknown) {
  const value = typeof raw === 'string' ? raw.trim() : raw
  if (value == null || value === '') failWorkflow(node, 'MISSING_BATCH_FIELD', { ...position, path })
  if (typeof value === 'string') {
    if (type === 'string' && value.isWellFormed()) return value.normalize('NFC')
    if (type === 'path' && relativePath(value)) return value
    if (type === 'resource' && /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]*$/u.test(value)) return value.normalize('NFC')
  }
  if (typeof value === 'number' || typeof value === 'string') {
    const number = Number(value)
    if (type === 'year' && /^[1-9]\d{3}$/u.test(String(value))) return number
    if (type === 'integer' && /^[+-]?\d+$/u.test(String(value)) && Number.isSafeInteger(number)) return number || 0
    if (type === 'number' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu.test(String(value)) && Number.isFinite(number)) {
      return number || 0
    }
  }
  failWorkflow(node, 'INVALID_BATCH_FIELD', { ...position, path })
}

function *sourceRows(node: WorkflowNodeV2, source: string, spec: z.infer<typeof table>) {
  if ('csv' in spec) yield* csvRows(node, source, spec.csv)
  else for (const [index, values] of spec.rows.entries()) yield { row: index + 1, values }
}

function checkBatchReferences(node: WorkflowNodeV2, { keyFields, sources, outputs }: WorkflowBatchManifest) {
  for (const field of keyFields) {
    if (isSensitiveWorkflowKey(field)) failWorkflow(node, 'INVALID_BATCH_FIELD', { path: 'params.batch.keyFields.' + field })
  }
  for (const [source, { inputs }] of Object.entries(sources)) {
    for (const [port, field] of Object.entries(inputs)) {
      if (isSensitiveWorkflowKey(field)) failWorkflow(node, 'INVALID_BATCH_FIELD', { source, port, path: field })
    }
  }
  for (const [port, template] of Object.entries(outputs ?? {})) {
    for (const [, key = ''] of template.matchAll(outputField)) {
      const field = key.slice(key.lastIndexOf('.') + 1)
      if (isSensitiveWorkflowKey(field)) failWorkflow(node, 'INVALID_OUTPUT_TEMPLATE', { port, path: key })
    }
  }
}

function joinSources(node: WorkflowNodeV2, { keyFields, sources }: WorkflowBatchManifest, limit: number) {
  const joined = new Map<string, Joined>()
  const slots: Record<string, Slot> = {}
  const tables = Object.entries(sources).sort(([a], [b]) => compare(a, b))
  const first = tables[0]
  if (!first || new Set(keyFields).size !== keyFields.length) failWorkflow(node, 'INVALID_BATCH', { path: 'params.batch' })
  const [primary, reference] = first
  for (const [source, spec] of tables) {
    const { columns, inputs } = spec
    for (const field of keyFields) {
      if (!Object.hasOwn(columns, field)) failWorkflow(node, 'MISSING_BATCH_FIELD', { source, path: field })
      if (columns[field] !== reference.columns[field]) failWorkflow(node, 'TYPE_MISMATCH', { source, path: field })
    }
    const bindings = Object.entries(inputs)
    if (!bindings.length) failWorkflow(node, 'MISSING_REQUIRED_INPUT', { source, path: 'inputs' })
    for (const [port, field] of bindings) {
      if (Object.hasOwn(slots, port)) failWorkflow(node, 'DUPLICATE_INPUT_BINDING', { source, port })
      const type = columns[field]
      if (type !== 'path' && type !== 'resource') {
        failWorkflow(node, 'MISSING_REQUIRED_INPUT', { source, port, path: `params.batch.sources.${source}.columns.${field}` })
      }
      slots[port] = { source, field, type }
    }
    const seen = new Map<string, Location>()
    for (const { row, values } of sourceRows(node, source, spec)) {
      const position = { source, row }
      const fields = Object.fromEntries(Object.entries(columns).map(([field, type]) =>
        [field, typedValue(node, position, field, type, values[field])]))
      for (const path of Object.keys(values)) {
        if (!Object.hasOwn(columns, path)) failWorkflow(node, 'INVALID_BATCH_FIELD', { ...position, path })
      }
      const itemKey = canonicalJson(Object.fromEntries(keyFields.map(field => [field, fields[field]])))
      const location = { nodeId: node.nodeId, ...position, itemKey }
      const conflict = seen.get(itemKey)
      if (conflict) failWorkflow(node, 'DUPLICATE_BATCH_KEY', { ...location, conflict })
      if (seen.size >= limit) failWorkflow(node, 'BUDGET_EXCEEDED', { ...location, path: 'budget.maxFanOutItems' })
      seen.set(itemKey, location)
      let sample = joined.get(itemKey)
      if (!sample) {
        if (source !== primary) failWorkflow(node, 'UNMATCHED_BATCH_KEY', { ...location, path: primary })
        sample = { location, fields: {}, inputs: {} }
        joined.set(itemKey, sample)
      }
      sample.fields[source] = fields
      for (const [port, field] of bindings) sample.inputs[port] = String(fields[field])
    }
    if (seen.size !== joined.size) {
      for (const [key, { location }] of joined) {
        if (!seen.has(key)) failWorkflow(node, 'UNMATCHED_BATCH_KEY', { ...location, path: source })
      }
    }
  }
  if (!joined.size) failWorkflow(node, 'INVALID_BATCH', { source: primary, path: 'rows' })
  return { joined, slots }
}

function renderOutputs(node: WorkflowNodeV2, batch: WorkflowBatchManifest, sample: Joined, targets: BatchOutputOwners) {
  if (!batch.outputs) return {}
  const { fields, location } = sample
  const variables = new Map<string, string | number | undefined>()
  for (const [source, values] of Object.entries(fields)) {
    for (const [key, value] of Object.entries(values)) {
      variables.set(`${source}.${key}`, value)
      variables.set(key, variables.has(key) && !batch.keyFields.includes(key) ? undefined : value)
    }
  }
  const outputs: Record<string, string> = {}
  for (const [port, template] of Object.entries(batch.outputs)) {
    const path = template.replace(outputField, (_, key: string) => {
      const value = variables.get(key)
      if (value === undefined) failWorkflow(node, 'INVALID_OUTPUT_TEMPLATE', { ...location, port, path: key })
      return String(value)
    }).normalize('NFC')
    if (/[{}]/u.test(path)) failWorkflow(node, 'INVALID_OUTPUT_TEMPLATE', { ...location, port, path: template })
    if (!relativePath(path)) failWorkflow(node, 'INVALID_OUTPUT_PATH', { ...location, port, path })
    const conflict = targets.get(path)
    if (conflict) failWorkflow(node, 'OUTPUT_PATH_CONFLICT', { ...location, port, path, conflict })
    targets.set(path, location)
    outputs[port] = path
  }
  return outputs
}

/**
 * @param node - Authored collection input or ordinary workflow node.
 * @param limit - Approved maximum samples per fan-out.
 * @param targets - Output owners scoped to this workflow compilation.
 * @returns Joined samples for a manifest input or undefined for ordinary nodes.
 * Throws WorkflowValidationError before row processing when a key, input binding or output template uses a credential column.
 */
export function compileWorkflowBatch(node: WorkflowNodeV2, limit: number, targets: BatchOutputOwners): CompiledWorkflowBatch | undefined {
  if (node.kind === 'tool' || !Object.hasOwn(node.params, 'batch')) return
  const { dataType, batch } = node.params
  if (node.kind !== 'input' || typeof dataType !== 'string' || !dataType.endsWith('[]')
    || ['value', 'items', 'path'].some(key => Object.hasOwn(node.params, key))) {
    failWorkflow(node, 'INVALID_BATCH', { path: 'params.batch' })
  }
  const parsed = manifest.safeParse(batch)
  if (!parsed.success) {
    const path = ['params', 'batch', ...(parsed.error.issues[0]?.path ?? [])].join('.')
    failWorkflow(node, 'INVALID_BATCH', { path })
  }
  checkBatchReferences(node, parsed.data)
  const { joined, slots } = joinSources(node, parsed.data, limit)
  const { content } = parsed.data
  const byPath = new Map(content?.map(file => [file.path, file]))
  const used = new Set<string>()
  const samples = [...joined].sort(([a], [b]) => compareWorkflowKeys(a, b)).map(([itemKey, sample]) => {
    const { fields, inputs } = sample
    const files = Object.entries(inputs).flatMap(([port, path]) => {
      if (!content || slots[port]?.type !== 'path') return []
      const file = byPath.get(path)
      if (!file) failWorkflow(node, 'INVALID_BATCH_FIELD', { port, itemKey, path: 'params.batch.content' })
      used.add(path)
      return [file]
    }).sort((a, b) => compare(a.path, b.path))
    const inputDigest = canonicalHash({ itemKey, fields, slots, inputs, ...(files.length && { files }) })
    return { itemKey, fields, inputs, inputDigest, outputs: renderOutputs(node, parsed.data, sample, targets) }
  })
  if (content && (!content.length || used.size !== content.length)) {
    failWorkflow(node, 'INVALID_BATCH_FIELD', { path: 'params.batch.content' })
  }
  return { keyFields: parsed.data.keyFields, slots, samples, ...(content && { content }) }
}
