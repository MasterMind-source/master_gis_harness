/** Views of stored invocation evidence and completed workflow receipts. */
import { auditedProducer, producerReceipt } from '@deepseek-ai/dsh-gis-workbench-policy'
import { createHash } from 'node:crypto'
import {
  extractDagStepFacts, type DagReceiptBundle, type DagReceiptStep, type DagStepFacts, type DagStepVerifier,
} from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

/** Deployment-selected projection and read budgets. */
export interface Limits {
  /** Maximum session bytes allowed by the deployment. */
  maxSessionBytes: number
  /** Maximum events allowed by the deployment. */
  maxEvents: number
  /** Maximum nodes allowed by the deployment. */
  maxNodes: number
  /** Maximum page size allowed by the deployment. */
  maxPageSize: number
  /** Maximum result bytes allowed by the deployment. */
  maxResultBytes: number
  /** Maximum parameter bytes allowed by the deployment. */
  maxParameterBytes: number
  /** Maximum string bytes allowed by the deployment. */
  maxStringBytes: number
  /** Maximum hash bytes allowed by the deployment. */
  maxHashBytes: number
  /** Bytes read per digest update. */
  hashChunkBytes: number
  /** Maximum depth allowed by the deployment. */
  maxDepth: number
}
/** Stable, non-sensitive refusal with no partial mutation. */
export class EvidenceError extends Error {
  /** @param code - machine-readable failure. @param message - bounded public diagnostic. */
  constructor(readonly code: string, message: string) { super(`GIS_EVIDENCE_${code}: ${message}`); this.name = 'EvidenceError' }
}
/** Query-local source pointer into an existing native event. */
export type Pointer = { sessionId: string; callId: string; seq: number; field: string }
/** Exact producer file location, never a separately issued artifact ID. */
export type Link = {
  pointer: Pointer
  role: 'input' | 'output' | 'evidence'
  path: string | null
  recordedHash: string | null
  integrity: string
  currentHash: string | null
}
/** A compact producer assertion, with no scientific endorsement. */
export type Claim = {
  pointer: Pointer
  producer: string
  status: string
  scope: string
  observations: Record<string, string | number | boolean | null>
}
/** One native invocation with its existing receipt and authorized file links. */
export type Node = {
  source: Pointer
  resultSource: Pointer | null
  resultSha256: string | null
  tool: string
  execution: string
  receiptBinding: string
  parameters: JsonValue
  parametersTruncated: boolean
  versions: Record<string, string>
  inputs: Link[]
  outputs: Link[]
  evidence: Link[]
  claims: Claim[]
  independentQc: 'NOT_VERIFIED'
  scientificCertification: 'NOT_VERIFIED'
}
/** Parsed caller selector; Session IDs never grant access. */
export interface Query {
  kind: 'session' | 'tool' | 'artifact' | 'evidence'
  project?: string
  projectRevision?: number
  sourceRevision?: string
  sessionId?: string
  revision?: string
  callId?: string
  path?: string
  sha256?: string
  field?: string
  offset: number
  limit: number
}
const secret = /secret|token|password|passwd|credential|api[_.-]?key|authorization|cookie|private[_.-]?key|connection[_.-]?string/i
const pathKey = /input|output|path|file|source|report|evidence|destination|cwd|root|directory|workspace/i
const hashPattern = /^[a-f0-9]{64}$/
/** @param value - untrusted stored JSON. @returns object fields or an empty record. */
export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
/** @param value - string to display. @param cap - UTF-8 byte cap. @returns clipped text without credential-bearing strings. */
export function text(value: string, cap: number): string {
  if (secret.test(value) || /(?:^|\s)(?:\/[^\s]+|[a-z]:[\\/][^\s]+)|https?:\/\/|bearer\s+\S+|(?:secret|password|token|api[_-]?key)\s*[:=]|:\/\/[^\s/@]+:[^\s/@]+@|-----BEGIN .*PRIVATE KEY|eyJ[a-z0-9_-]+\./i.test(value)) return '[REDACTED]'
  return Buffer.from(value).subarray(0, cap).toString('utf8')
}
function parameters(raw: unknown, limits: Limits): { value: JsonValue; truncated: boolean } {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > limits.maxParameterBytes) return { value: null, truncated: true }
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch (_invalidArguments) { return { value: null, truncated: true } }
  let remaining = limits.maxParameterBytes, truncated = false
  function visit(value: unknown, depth: number, sensitivePath = false): JsonValue {
    if (depth > limits.maxDepth || remaining <= 0) { truncated = true; return '[OMITTED]' }
    if (typeof value === 'string' && sensitivePath) { truncated = true; return '[PATH: see authorized links]' }
    if (typeof value === 'string') { const out = text(value, Math.min(limits.maxStringBytes, remaining)); remaining -= Buffer.byteLength(out); if (out.length < value.length) truncated = true; return out }
    if (value === null || typeof value === 'boolean' || typeof value === 'number') { remaining -= 16; return value }
    if (Array.isArray(value)) {
      if (value.length > 32) truncated = true
      return value.slice(0, 32).map(v => visit(v, depth + 1, sensitivePath))
    }
    const entries = Object.entries(object(value)); if (entries.length > 32) truncated = true
    return Object.fromEntries(entries.slice(0, 32).map(([key, child]) => {
      remaining -= Buffer.byteLength(key)
      return [Buffer.from(key).subarray(0, limits.maxStringBytes).toString('utf8'), secret.test(key) ? '[REDACTED]' : visit(child, depth + 1, sensitivePath || pathKey.test(key))]
    }))
  }
  return { value: visit(parsed, 0), get truncated() { return truncated } }
}
function link(raw: unknown, role: Link['role'], pointer: Pointer): Link[] {
  const value = object(raw)
  if (typeof value.path !== 'string' || value.path.length === 0 || value.path.length > 4096) return []
  return [{ pointer, role, path: value.path, recordedHash: typeof value.sha256 === 'string' && hashPattern.test(value.sha256) ? value.sha256 : null, integrity: 'NOT_VERIFIED', currentHash: null }]
}
function receipt(
  message: Record<string, unknown>, limits: Limits,
): { value: Record<string, unknown>; part: number; sha256: string } | null {
  if (!Array.isArray(message.content)) return null
  // Multiple JSON bodies do not identify one canonical producer receipt.
  const parsed: Array<{ value: Record<string, unknown>; part: number; sha256: string }> = []
  for (const [index, raw] of message.content.entries()) {
    const part = object(raw)
    if (part.type !== 'text' || typeof part.text !== 'string') continue
    if (Buffer.byteLength(part.text) > limits.maxResultBytes) return null
    try {
      const value = object(JSON.parse(part.text))
      if (Object.keys(value).length) parsed.push({ value, part: index, sha256: sha256(part.text) })
    } catch (_notReceipt) { /* Plain tool text is not a receipt. */ }
    if (parsed.length > 1) return null
  }
  return parsed[0] ?? null
}
function claims(value: Record<string, unknown>, base: Pointer, tool: string, limits: Limits): Claim[] {
  const result: Claim[] = []
  for (const key of ['qc', 'validationStatus', 'engineeringValidation', 'scientificCertification']) {
    if (value[key] === undefined) continue
    const raw = value[key], fields = object(raw), observations: Claim['observations'] = {}
    for (const field of ['readbackPassed','geometryPreserved','fieldSchemaMatches','featureCountMatches','sourceFeatures','cleanedFeatures','quarantinedFeatures','fullReadCountMatches','passed','status']) {
      const v = fields[field]
      if (typeof v === 'boolean' || typeof v === 'number' && Number.isFinite(v)) observations[field] = v
      else if (typeof v === 'string') observations[field] = text(v, limits.maxStringBytes)
    }
    result.push({ pointer: { ...base, field: `${base.field}.${key}` }, producer: tool,
      status: typeof raw === 'string' ? text(raw, limits.maxStringBytes) : typeof fields.status === 'string' ? text(fields.status, limits.maxStringBytes) : 'UNKNOWN',
      scope: key === 'qc' ? 'PRODUCER_REPORTED_QC' : key, observations })
  }
  return result
}
/** Pair exact native calls/results; any reused call ID makes the invocation ambiguous.
 * @param events - bounded native stored events.
 * @param sessionId - authorized native identity.
 * @param limits - deployment-selected budgets.
 * @param signal - cooperative cancellation.
 * @returns invocation views with file locations requiring authorization before display.
 */
export function projectEvents(events: readonly unknown[], sessionId: string, limits: Limits, signal: AbortSignal): Node[] {
  const rawPairs = new Map<string, unknown[]>()
  const calls = new Map<string, Array<{ seq: number; name: string; arguments: unknown }>>()
  const results = new Map<string, Array<{ seq: number; message: Record<string, unknown>; error: unknown }>>()
  for (const raw of events) {
    signal.throwIfAborted()
    const event = object(raw), data = object(event.data)
    if (!Number.isSafeInteger(event.seq)) throw new EvidenceError('MALFORMED', 'Stored event has no native sequence')
    const id = event.type === 'tool/call' ? data.callId : event.type === 'tool/result' ? object(data.message).toolCallId : null
    if (typeof id === 'string') {
      const pair = rawPairs.get(id) ?? []
      pair.push(raw)
      rawPairs.set(id, pair)
    }
    if (event.type === 'tool/call' && typeof data.callId === 'string' && typeof data.name === 'string') {
      const entries = calls.get(data.callId) ?? []
      entries.push({ seq: event.seq as number, name: data.name, arguments: data.arguments }); calls.set(data.callId, entries)
    }
    if (event.type === 'tool/result') {
      const message = object(data.message)
      if (typeof message.toolCallId !== 'string') continue
      const entries = results.get(message.toolCallId) ?? []
      entries.push({ seq: event.seq as number, message, error: data.error }); results.set(message.toolCallId, entries)
    }
  }
  const nodes: Node[] = []
  for (const [callId, entries] of calls) {
    signal.throwIfAborted()
    const call = entries[0]
    if (!call || !auditedProducer(call.name)) continue
    if (nodes.length >= limits.maxNodes) throw new EvidenceError('LIMIT', 'Invocation count exceeds projection budget')
    if (callId.length > limits.maxStringBytes) throw new EvidenceError('LIMIT', 'Stored call identity exceeds display budget')
    const matches = results.get(callId) ?? [], found = matches[0]
    const ambiguous = entries.length !== 1 || matches.length > 1 || found !== undefined && found.seq <= call.seq
    const parsed = found ? receipt(found.message, limits) : null, value = parsed?.value ?? {}
    const execution = object(value.execution)
    // Execution fields are independent of producer QC, including validationStatus.
    const states = [value.state, value.status, execution.state, execution.status].filter(v => v !== undefined)
    const failed = found?.message.isError === true || found?.error !== undefined
      || value.success === false || execution.success === false || value.error !== undefined || execution.error !== undefined
      || states.some(v => typeof v === 'string' && /^(failed|failure|cancelled|canceled|aborted|error|timeout|timed_out)$/i.test(v))
      || (execution.exitCode !== undefined && execution.exitCode !== 0)
      || (value.exitCode !== undefined && value.exitCode !== 0)
    const paired = !ambiguous && found !== undefined && found.message.isError === false
    // Current success receipts may omit state; any explicit unfamiliar or nonterminal state blocks completion.
    const completed = paired && !failed && value.success === true
      && states.every(v => typeof v === 'string' && /^(completed|succeeded|success)$/i.test(v))
    let bound = false
    if (completed) {
      try {
        producerReceipt(rawPairs.get(callId) ?? [], callId, sessionId, (code) => { throw new EvidenceError(code, 'Unverified producer') })
        bound = true
      } catch (error) {
        if (!(error instanceof EvidenceError)) throw error
      }
    }
    const base = { sessionId, callId, seq: call.seq, field: 'data.arguments' }
    const resultSource = found && parsed ? { sessionId, callId, seq: found.seq, field: `data.message.content[${parsed.part}].text` } : null
    const params = parameters(call.arguments, limits), versions: Record<string, string> = {}
    for (const key of ['toolVersion','pluginVersion','algorithmVersion','ruleSetVersion']) versions[key] = typeof value[key] === 'string' ? text(value[key], limits.maxStringBytes) : 'UNKNOWN'
    for (const key of ['gdal','proj','geos','qgis','version','helperSha256']) if (typeof object(value.engine)[key] === 'string') versions[`engine.${key}`] = text(object(value.engine)[key] as string, limits.maxStringBytes)
    if (typeof value.schemaVersion === 'number') versions.schemaVersion = String(value.schemaVersion)
    if ((call.name === 'map.export_layout' || call.name === 'map.produce') && bound) versions['backend.version'] = String(object(value.backend).version)
    const at = (field: string): Pointer => ({ ...(resultSource ?? base), field: `${resultSource?.field ?? base.field}.${field}` })
    const inputs = [...link(value.input, 'input', at('input')), ...link(value.source, 'input', at('source'))]
    if (Array.isArray(value.inputs)) for (const [index, input] of value.inputs.slice(0, 16).entries()) inputs.push(...link(input, 'input', at(`inputs[${index}]`)))
    // Topology's immutable sources record before/after digests instead of sha256.
    if (call.name === 'vector.topology.validate') for (const key of ['input','domain']) {
      const source = object(object(value.sources)[key])
      if (source.beforeSha256 === source.afterSha256) inputs.push(...link({ path: source.path, sha256: source.beforeSha256 }, 'input', at(`sources.${key}`)))
    }
    const outputs = link(value.output, 'output', at('output'))
    // Zonal statistics records its second source as `zones`, not a generic input array.
    if (call.name === 'raster.zonal_statistics') inputs.push(...link(value.zones, 'input', at('zones')))
    const evidence: Link[] = []
    // Only existing receipt fields are locators. No synthetic evidence IDs or external pulls.
    for (const key of ['evidence', 'report']) evidence.push(...link(value[key], 'evidence', at(key)))
    nodes.push({ source: base, resultSource, resultSha256: parsed?.sha256 ?? null, tool: call.name,
      execution: ambiguous ? 'AMBIGUOUS' : failed ? 'FAILED_OR_CANCELLED' : completed ? 'COMPLETED' : 'UNKNOWN',
      receiptBinding: bound ? 'RECORDED_IDENTITY_MATCH' : 'NOT_VERIFIED', parameters: params.value, parametersTruncated: params.truncated, versions,
      inputs, outputs, evidence, claims: resultSource ? claims(value, resultSource, call.name, limits) : [],
      independentQc: 'NOT_VERIFIED', scientificCertification: 'NOT_VERIFIED' })
  }
  return nodes
}
function sha256(bytes: Uint8Array | string): string { return createHash('sha256').update(bytes).digest('hex') }

/** Producer-only page identity survives the query's own durable call/result events.
 * @param nodes - projection before mutable file checks.
 * @returns SHA-256 of current producer facts, never a new durable identity.
 */
export function projectionRevision(nodes: readonly Node[]): string { return sha256(JSON.stringify(nodes)) }

/** Project the completed DAG independently of the Session history.
 * @param bundle - Authorized Host export for the requested run.
 * @param verifyStep - Scheduler verifyStepReceipt implementation.
 * @param signal - Caller lifetime.
 * @returns Ordered nodes preserving the full receipts, their parent links and recorded artifact claims.
 * DagReceiptError rejects an invalid run before returning any nodes. Callers authorize and check files separately.
 */
export function projectDagReceipts<S extends DagReceiptStep>(
  bundle: DagReceiptBundle<S>, verifyStep: DagStepVerifier<S>, signal?: AbortSignal,
): Omit<ReturnType<typeof extractDagStepFacts<S>>, 'steps'> & {
  nodes: (DagStepFacts<S> & {
    source: { runId: string; stepId: string; itemKey: string; executionSeq: number }
    receiptBinding: 'DAG_RECEIPT_MATCH'
    independentQc: 'NOT_VERIFIED'
    scientificCertification: 'NOT_VERIFIED'
  })[]
} {
  const { steps, ...run } = extractDagStepFacts(bundle, verifyStep, signal)
  return {
    ...run,
    nodes: steps.map(({ receipt, facts }) => ({
      receipt,
      facts,
      source: { runId: run.runId, stepId: receipt.stepId, itemKey: receipt.itemKey, executionSeq: receipt.executionSeq },
      receiptBinding: 'DAG_RECEIPT_MATCH' as const,
      independentQc: 'NOT_VERIFIED' as const,
      scientificCertification: 'NOT_VERIFIED' as const,
    })),
  }
}
