/** Shared host contract. Each consumer checks native events independently. */
import { auditedProducer, matchesReceiptV2, nativeFacts, verifiedNativeReceipt } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/cordis'

/** Identifies a linked result and the revisions pinned when the project authorized it. */
export interface ProjectReceiptRequest {
  project: string
  projectRevision: number
  sessionId: string
  sourceRevision: string
  callId: string
}
declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Ask the project owner to revalidate a linked output against the current grants and file bytes.
     * @mode serial
     * @param exec - Tool invocation and cancellation signal.
     * @param request - Project revision, source Session and linked call to verify.
     * @returns The authorized path and digest, or undefined when no handler grants access.
     */
    'gis/authorize-receipt-v1'(exec: ToolRunContext, request: ProjectReceiptRequest): Promise<{ path: string; sha256: string } | undefined>
  }
}

/**
 * Read fields from a tool result or a stored Session event.
 * @param value - Parsed JSON.
 * @returns Object fields or an empty record for arrays and primitives.
 */
export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}
/** Match only reviewed native receipt formats, including producers whose version
 * lives in a backend or nested style field. Never infer a version from a suffix.
 * @param r - parsed tool result from the invoking Session.
 * @returns Whether the producer and schema match a known pair.
 */
function approved(r: Record<string, unknown>): boolean {
  const producer = auditedProducer(r.tool)
  if (!producer) return false
  if (r.receiptVersion === 'gis.receipt.v2') {
    if (!matchesReceiptV2(r)) return false
    if (r.workbench === undefined) return true
    const { workbench: _id, verifiedFacts: _facts, deliveryCard: _card, receiptVersion: _version, ...native } = r
    return approved(native)
  }
  if (r.composite !== undefined || (producer.receiptVersion === 2 && !['algebra', 'map'].includes(producer.profile ?? ''))) return false
  if (r.receiptVersion !== undefined && r.receiptVersion !== 1 && r.receiptVersion !== 'gis.receipt.v1') return false
  if (r.verifiedFacts !== undefined || r.deliveryCard !== undefined) return false
  const { profile, id, version } = producer
  if (profile === 'native' || profile === 'schema') {
    return r.schemaVersion === 1 && r.pluginVersion === version && r.toolVersion === version &&
      r.plugin === (profile === 'schema' ? undefined : id)
  }
  if (r.schemaVersion !== undefined || r.toolVersion !== undefined) return false
  switch (profile) {
    case 'algebra':
      // Algebra v1 has no explicit version field. Pin its nested identity and readback contract.
      return r.plugin === id && r.pluginVersion === undefined &&
        typeof object(r.context).sessionId === 'string' && object(r.qc).readbackVerified === true &&
        object(r.qc).inputHashesVerified === true && object(r.backend).network === 'disabled' &&
        typeof r.executionId === 'string' && r.executionId.length > 0 &&
        typeof object(r.output).path === 'string' && /^[a-f0-9]{64}$/.test(String(object(r.output).sha256))
    case 'versioned':
      return r.plugin === id && r.pluginVersion === version
    case 'topology':
      return r.plugin === id && r.pluginVersion === version && r.ruleSetVersion === 'topology-v1'
    case 'style':
      return (
        r.plugin === undefined &&
        r.pluginVersion === version &&
        (r.style === undefined || object(r.style).schemaVersion === 1) &&
        object(r.qc).readbackPassed === true
      )
    case 'map':
    case 'layout': {
      if (r.plugin !== undefined || r.pluginVersion !== undefined) return false
      const backend = object(r.backend)
      if (backend.name !== 'PyQGIS' || backend.version !== '3.44.12-Solothurn') return false
      const layout = object(profile === 'map' ? r.map : r.layout)
      const qc = object(r.qc)
      const { width, height } = layout
      const validLayout = profile === 'map' && layout.thematic !== undefined
        ? object(layout.thematic).layoutVersion === 2
          && typeof width === 'number' && Number.isInteger(width) && width > 0 && width <= 4800
          && typeof height === 'number' && Number.isInteger(height) && height > 0 && height <= 4800
          && width * height <= 16_000_000
        : width === 1260 && height === 840
      return (
        validLayout && Array.isArray(r.inputs) && [2, 3].includes(r.inputs.length) &&
        object(r.output).mediaType === 'image/png' &&
        object(r.execution).state === 'completed' &&
        qc.status === 'PASSED' &&
        qc.readbackPassed === true &&
        qc.sourceMatch === true
      )
    }
    default:
      return false
  }
}

function approvedChart(
  value: Record<string, unknown>, identity: { tool: string; plugin: string; sessionId: string; callId: string },
): boolean {
  if (value.tool !== identity.tool || value.plugin !== identity.plugin || value.output !== undefined) return false
  if (value.receiptVersion === 'gis.receipt.v2') {
    const workbench = object(value.workbench)
    return Object.entries(identity).every(([key, field]) => workbench[key] === field) && matchesReceiptV2(value)
  }
  return value.workbench === undefined && value.verifiedFacts === undefined && value.deliveryCard === undefined
    && nativeFacts(value, identity) !== undefined
}

/** Validate a unique ordered raw event pair against the audited receipt formats.
 * @param events - native Session events
 * @param id - expected call
 * @param session - source Session
 * @param fail - consumer refusal
 * @param readback - Authorized companion bytes or production.json. A lookup without manifest bytes grants no layout access.
 * @returns Normalized identity with original receipt fields. Charts retain their published outputs array.
 */
export function producerReceipt(
  events: readonly unknown[], id: string, session: string, fail: (code: string) => never,
  readback?: Uint8Array,
): Record<string, unknown> {
  if (!id || id.length > 128 || /[\x00-\x1f]/.test(id)) fail('RECEIPT_ID')
  let call: string | undefined
  let seq = -1
  let result: Record<string, unknown> | undefined
  for (const raw of events) {
    const event = object(raw),
      data = object(event.data),
      message = object(data.message)
    if (event.type === 'tool/call' && data.callId === id) {
      if (call !== undefined || typeof data.name !== 'string' || typeof event.seq !== 'number' || !Number.isSafeInteger(event.seq)) fail('AMBIGUOUS')
      call = data.name
      seq = event.seq
    }
    if (event.type !== 'tool/result' || message.toolCallId !== id) continue
    if (
      !call ||
      result ||
      typeof event.seq !== 'number' || !Number.isSafeInteger(event.seq) ||
      event.seq <= seq ||
      message.isError !== false ||
      data.error !== undefined ||
      !Array.isArray(message.content) ||
      message.content.length !== 1
    )
      fail('RECEIPT')
    const part = object(message.content[0])
    if (part.type !== 'text' || typeof part.text !== 'string' || Buffer.byteLength(part.text) > 1048576) fail('RECEIPT')
    try {
      result = object(JSON.parse(part.text))
    } catch {
      fail('RECEIPT')
    }
  }
  const producer = auditedProducer(call)
  if (!result || !call || !producer) fail('PRODUCER')
  const native = producer.profile === 'native-v2'
  const identity = { tool: call, plugin: producer.id, sessionId: session, callId: id }
  if (native) {
    if (!verifiedNativeReceipt(result, identity, readback)) fail('PRODUCER')
  } else if (producer.profile === 'cartography-production') {
    if (result.tool !== call || !matchesReceiptV2(result, readback)) fail('PRODUCER')
  } else if (producer.profile === 'map-chart') {
    if (!approvedChart(result, identity)) fail('PRODUCER')
  } else if (result.tool !== call || result.success !== true || !approved(result)) fail('PRODUCER')
  if (!matchesIdentity(result, session, id, native)) fail('PRODUCER')
  for (const state of [result, object(result.execution)]) {
    if (
      state.error !== undefined ||
      (state.success !== undefined && state.success !== true) ||
      (state.exitCode !== undefined && state.exitCode !== 0)
    )
      fail('EXECUTION')
    // Native result status is checked by the producer's own format.
    for (const v of native && state === result ? [state.state] : [state.state, state.status]) {
      if (v !== undefined && (typeof v !== 'string' || !/^(completed|succeeded|success)$/i.test(v))) fail('EXECUTION')
    }
  }
  if (
    result.execution !== undefined &&
    (result.execution === null || typeof result.execution !== 'object' || Array.isArray(result.execution))
  )
    fail('EXECUTION')
  return { ...result, tool: call, sessionId: session, callId: id }
}

function matchesIdentity(value: Record<string, unknown>, session: string, id: string, native: boolean) {
  const nested = object(value.context)
  const identities = [value, nested].filter(row => row.sessionId !== undefined || row.callId !== undefined)
  if ((!native && !identities.length) || identities.some(row => row.sessionId !== session || row.callId !== id)) return false
  const output = object(value.output)
  return (output.sessionId === undefined || output.sessionId === session) && (output.callId === undefined || output.callId === id)
}

/** Preserve the historical v1-only reader for Track A.
 * @param events - Native Session records.
 * @param id - Expected call.
 * @param session - Source Session.
 * @param fail - Consumer refusal.
 * @returns Original v1 receipt with normalized identity.
 */
export function producerReceiptV1(
  events: readonly unknown[], id: string, session: string, fail: (code: string) => never,
): Record<string, unknown> {
  const value = producerReceipt(events, id, session, fail)
  if (value.receiptVersion === 'gis.receipt.v2' || object(value.evidence).receiptVersion === 'gis.receipt.v2'
    || auditedProducer(value.tool)?.profile === 'map-chart') fail('PRODUCER')
  return value
}
