/** Session-local references to omitted message fragments. Only an authorized reader can supply the original event. */
import { createHash } from 'node:crypto'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import type { SessionEvent, SessionSeq } from './types.ts'

/** Minimum UTF-8 bytes per payload. False preserves that class at every size. */
export interface HistoricalCodePolicy {
  readonly enabled: boolean
  readonly assistantCodeBytes: number | false
  readonly sourceBytes: number | false
  readonly workflowBytes: number | false
  readonly toolOutputBytes: number | false
}

/** Default thresholds for explicit model projections. Ordinary Session history is unaffected. */
export const DEFAULT_HISTORICAL_CODE_POLICY: HistoricalCodePolicy = Object.freeze({
  enabled: true,
  assistantCodeBytes: 2048,
  sourceBytes: 1024,
  workflowBytes: 4096,
  toolOutputBytes: 4096,
})

/**
 * Resolve and validate every configured threshold, including disabled policies.
 * @param input - untrusted configuration fragment.
 * @returns immutable policy with omitted fields filled in.
 * @throws TypeError for unknown fields, invalid switches or non-positive, unsafe byte counts.
 */
export function resolveHistoricalCodePolicy(input: unknown = {}): HistoricalCodePolicy {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || ![Object.prototype, null].includes(Reflect.getPrototypeOf(input))) {
    throw new TypeError('historicalCodePolicy must be an object')
  }
  const fields: Record<string, unknown> = { ...input }
  for (const [key, value] of Object.entries(fields)) {
    if (!Object.hasOwn(DEFAULT_HISTORICAL_CODE_POLICY, key)) throw new TypeError(`Unknown historicalCodePolicy.${key}`)
    if (key === 'enabled' ? typeof value !== 'boolean'
      : value !== false && (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)) {
      throw new TypeError(`Invalid historicalCodePolicy.${key}`)
    }
  }
  return Object.freeze({ ...DEFAULT_HISTORICAL_CODE_POLICY, ...fields })
}

/** Opaque, session-scoped fragment identity. It conveys no permission to inspect or execute. */
export type HistoricalReadBackRef = Branded<'HistoricalReadBackRef'>

/** Reasons a historical reference must be replaced by a fresh authorized read. */
export type HistoricalInvalidation = 'revoked' | 'invalidated' | 'unreadable' | 'digest-mismatch'

/** Model-visible description. The digest covers the exact omitted string, including JSON or fence delimiters. */
export interface HistoricalPayloadHandle {
  readonly kind: 'assistant-code' | 'extension-source' | 'geoai-script' | 'workflow-arguments' | 'tool-output'
  /** Relative logical address in this Session, never a filesystem target. */
  readonly relativePath: string
  readonly sha256: string
  readonly language: string
  readonly symbolsOrIntent: string
  readonly outputSummary: string
  readonly readBackRef: HistoricalReadBackRef
  readonly valid: boolean
  readonly invalidReason?: HistoricalInvalidation
  readonly requiresReadBack: true
  readonly executionAuthorized: false
}

const owner = Symbol('historical read-back decisions')
type Decisions = Map<HistoricalReadBackRef, HistoricalInvalidation>

/** A single replaced fragment. Offsets are UTF-16 indices in the original block's text or arguments. */
export interface ModelMessageEviction {
  readonly seq: SessionSeq
  readonly turn: number
  readonly completedSeq: SessionSeq
  readonly blockIndex: number
  readonly start: number
  readonly end: number
  readonly handle: HistoricalPayloadHandle
  readonly [owner]?: Decisions
}

/**
 * Keep live refusals out of serialized metadata and fingerprints.
 * @param eviction - fragment descriptor owned by this projection.
 * @param decisions - live Session decisions, absent during detached replay.
 * @returns immutable descriptor bound to its owner's read-back state.
 */
export function bindEviction(eviction: ModelMessageEviction, decisions?: Decisions): ModelMessageEviction {
  if (decisions) Object.defineProperty(eviction, owner, { value: decisions })
  return Object.freeze(eviction)
}

/** Hash an omitted fragment or its projection metadata.
 * @param value - exact fragment or serialized eviction metadata.
 * @returns lowercase SHA-256 of the UTF-8 bytes.
 */
export function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/**
 * Identify a fragment by message, position and bytes.
 * @param position - original fragment position in this Session.
 * @param messageId - durable message identity.
 * @param sha256 - digest of the omitted fragment.
 * @returns stable key for replay and invalidation.
 */
export function fragmentRef(
  position: Pick<ModelMessageEviction, 'seq' | 'blockIndex' | 'start' | 'end'>,
  messageId: string,
  sha256: string,
): HistoricalReadBackRef {
  const { seq, blockIndex, start, end } = position
  return brandString<HistoricalReadBackRef>(digest(JSON.stringify([messageId, seq, blockIndex, start, end, sha256])))
}

/** Failed reads return only the invalid handle. A successful inspection still grants no execution rights. */
export type HistoricalReadBack =
  | { readonly ok: true; readonly payload: string }
  | { readonly ok: false; readonly handle: HistoricalPayloadHandle & { valid: false; invalidReason: HistoricalInvalidation } }

/**
 * Inspect one original fragment using a freshly authorized, same-Session event reader.
 * @param eviction - trusted projection metadata, never model-generated JSON.
 * @param read - check current access and return the event, a refusal reason or undefined if unavailable.
 * @returns verified content or an invalid handle. A live Session retains refusals for subsequent projections.
 */
export function readBackHistoricalPayload(
  eviction: ModelMessageEviction,
  read: (seq: SessionSeq) => SessionEvent | HistoricalInvalidation | undefined,
): HistoricalReadBack {
  const { handle, seq, blockIndex, start, end } = eviction
  const decisions = eviction[owner]
  const refuse = (invalidReason: HistoricalInvalidation): HistoricalReadBack => {
    decisions?.set(handle.readBackRef, invalidReason)
    return { ok: false, handle: Object.freeze({ ...handle, valid: false, invalidReason }) }
  }
  const known = decisions?.get(handle.readBackRef) ?? handle.invalidReason
  if (!handle.valid || known) return refuse(known ?? 'invalidated')
  let event: ReturnType<typeof read>
  try {
    event = read(seq)
  } catch (_error) {
    // Reader failures may contain sensitive details. Never fall back to cached text.
    return refuse('unreadable')
  }
  if (typeof event === 'string') return refuse(event)
  if (!event || event.seq !== seq || (event.type !== 'assistant/message' && event.type !== 'tool/result')) {
    return refuse('unreadable')
  }
  const { message } = event.data
  const block = message.content[blockIndex]
  const raw = block?.type === 'text' ? block.text : block?.type === 'tool-call' ? block.arguments : undefined
  if (raw === undefined || start < 0 || end > raw.length || start >= end) return refuse('unreadable')
  const payload = raw.slice(start, end)
  if (digest(payload) !== handle.sha256 || fragmentRef(eviction, message.id, handle.sha256) !== handle.readBackRef) {
    return refuse('digest-mismatch')
  }
  return { ok: true, payload }
}
