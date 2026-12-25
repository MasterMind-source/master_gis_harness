/** Request-only history derived from the committed surface. No tool dispatch or log writes occur during replay. */
import assert from 'node:assert/strict'
import type { Message } from '@deepseek-ai/dsh-llm'
import { bindEviction, digest, fragmentRef, resolveHistoricalCodePolicy } from './historical-payload.ts'
import type {
  HistoricalCodePolicy, HistoricalInvalidation, HistoricalPayloadHandle, HistoricalReadBackRef, ModelMessageEviction,
} from './historical-payload.ts'
import { historicalTurns } from './historical-turns.ts'
import { SurfaceManager, type SessionMessageProjection } from './surface.ts'
import type { SessionEvent, SessionSeq } from './types.ts'

/** Supply the same policy and logged decisions at the same prefix for deterministic replay. */
export interface ModelMessageProjectionOptions {
  readonly historicalCodePolicy?: Partial<HistoricalCodePolicy>
  /** Pin additional editing, pending approval, recovery or inspection turns. */
  readonly protectedTurns?: ReadonlySet<number>
  /** Preserve all original surface messages for explicit inspection. */
  readonly verbatim?: boolean
  /** Session-local refusals from current authorization and read-back checks. */
  readonly invalidations?: ReadonlyMap<HistoricalReadBackRef, HistoricalInvalidation>
}

/** Reprice by sequence and invalidate earlier usage anchors when the eviction fingerprint changes. */
export interface ModelMessageProjection {
  readonly messages: readonly Message[]
  /** Same messages in surface order, excluding dormant nodes. */
  readonly bySeq: ReadonlyMap<SessionSeq, Message>
  readonly evictions: readonly ModelMessageEviction[]
  /** Covers positions, content hashes and validity. Unrelated tail appends leave this unchanged. */
  readonly evictionFingerprint: string
}

type Description = Pick<HistoricalPayloadHandle, 'kind' | 'language' | 'symbolsOrIntent'>
type Threshold = number | false

function toolPayload(name: string, result: boolean, policy: HistoricalCodePolicy):
  (Description & { threshold: Threshold }) | undefined {
  const tool = name.replaceAll(/[.-]/gu, '_')
  if (result && /^(?:gis_)?(?:extension_run_operator|operator|format_decode)$/u.test(tool)) {
    return { kind: 'tool-output', language: 'json', symbolsOrIntent: name, threshold: policy.toolOutputBytes }
  }
  if ((!result && tool === 'geoai_run_python') || (result && /^geoai_scaffold_(?:vision|tabular)$/u.test(tool))) {
    return { kind: 'geoai-script', language: 'python', symbolsOrIntent: name, threshold: policy.sourceBytes }
  }
  if (!result && tool === 'gis_extension_author') {
    return { kind: 'extension-source', language: 'python', symbolsOrIntent: name, threshold: policy.sourceBytes }
  }
  if (!result && /^(?:gis_)?(?:workflow|csv)(?:_\w+)?$/u.test(tool)) {
    return { kind: 'workflow-arguments', language: 'json', symbolsOrIntent: name, threshold: policy.workflowBytes }
  }
}

/** Match complete Markdown fences in linear order, leaving prose and incomplete edits untouched. */
function* fences(text: string) {
  let open: { start: number; marker: string; language: string } | undefined
  for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)/gmu)) {
    const [, marker, rawInfo] = match
    assert(marker !== undefined && rawInfo !== undefined, 'Missing Markdown fence capture')
    const info = rawInfo.trim()
    if (!open) {
      const language = /^[\w+#.-]{1,32}(?=\s|$)/u.exec(info)?.[0] ?? 'code'
      open = { start: match.index, marker, language }
    } else if (!info && marker.startsWith(open.marker)) {
      yield { start: open.start, end: match.index + match[0].length, language: open.language }
      open = undefined
    }
  }
}

/**
 * Replay a complete log prefix using the same surface interpreters as its Session.
 * @param events - contiguous committed events starting at sequence zero.
 * @param options - policy and read-side protections for this prefix.
 * @param surface - detached projection definitions or the owning Session's live surface for these events.
 * @param decisions - live read-back refusals owned by the projecting Session.
 * @returns messages and pricing metadata. Unchanged messages retain their original identity.
 * @throws if policy validation or the canonical surface fold fails.
 */
export function projectModelMessages(
  events: readonly SessionEvent[],
  options: ModelMessageProjectionOptions = {},
  surface: readonly SessionMessageProjection[] | Pick<SurfaceManager, 'nodes' | 'deriveEventMessage'> = [],
  decisions?: Map<HistoricalReadBackRef, HistoricalInvalidation>,
): ModelMessageProjection {
  const policy = resolveHistoricalCodePolicy(options.historicalCodePolicy)
  const reader = 'nodes' in surface ? surface : new SurfaceManager(events, undefined, surface)
  const bySeq = new Map<SessionSeq, Message>()
  for (const seq of reader.nodes) {
    const event = events[seq]
    assert(event !== undefined, 'Missing session event for a visible message')
    const message = reader.deriveEventMessage(event)
    if (!message) continue
    if (message.role === 'user' && message.source.kind === 'user' && 'verifiedSelections' in message.source) {
      // RPC evidence is audit-only. The authorized context message owns the visible copy.
      const { verifiedSelections: _evidence, ...source } = message.source
      bySeq.set(seq, Object.freeze({ ...message, source: Object.freeze(source) }))
    } else bySeq.set(seq, message)
  }
  const evictions: ModelMessageEviction[] = []
  if (policy.enabled && !options.verbatim) {
    const { eligible, revoked } = historicalTurns(events, bySeq, options.protectedTurns)
    for (const [seq, history] of eligible) {
      const event = events[seq]
      assert(event !== undefined, 'Missing session event for an eligible historical message')
      if (event.type !== 'assistant/message' && event.type !== 'tool/result') continue
      const { turn, message } = event.data
      // Never bypass a plugin's content decision by recovering a hidden block from the audit log.
      if (bySeq.get(seq) !== message) continue
      const before = evictions.length
      const content = message.content.map((block, blockIndex) => {
        const call = message.role === 'tool' ? history.calls.get(message.toolCallId)
          : block.type === 'tool-call' ? history.calls.get(block.id) : undefined
        function replace(payload: string, start: number, description: Description): string {
          const position = { seq, blockIndex, start, end: start + payload.length }
          const sha256 = digest(payload)
          const readBackRef = fragmentRef(position, message.id, sha256)
          const invalidReason = call?.snapshot && revoked.has(call.snapshot) ? 'revoked'
            : call?.invalid ?? decisions?.get(readBackRef) ?? options.invalidations?.get(readBackRef)
          if (invalidReason) decisions?.set(readBackRef, invalidReason)
          const { kind, language, symbolsOrIntent } = description
          const handle: HistoricalPayloadHandle = Object.freeze({
            kind, relativePath: `events/${seq}/blocks/${blockIndex}/${start}-${position.end}`,
            sha256, language, symbolsOrIntent,
            outputSummary: `${Buffer.byteLength(payload)} bytes omitted. Re-read with current authorization before use.`,
            readBackRef, valid: !invalidReason, ...(invalidReason && { invalidReason }),
            requiresReadBack: true, executionAuthorized: false,
          })
          evictions.push(bindEviction({ ...position, turn, completedSeq: history.completedSeq, handle }, decisions))
          return JSON.stringify(handle)
        }

        if (call && (block.type === 'text' || block.type === 'tool-call')) {
          const description = toolPayload(call.block.name, message.role === 'tool', policy)
          const payload = block.type === 'text' ? block.text : block.arguments
          if (description && description.threshold !== false && Buffer.byteLength(payload) >= description.threshold) {
            const replacement = replace(payload, 0, description)
            return Object.freeze(block.type === 'text' ? { ...block, text: replacement } : { ...block, arguments: replacement })
          }
        }
        if (message.role !== 'assistant' || block.type !== 'text' || policy.assistantCodeBytes === false) return block
        const parts: string[] = []
        let cursor = 0
        for (const { start, end, language } of fences(block.text)) {
          const code = block.text.slice(start, end)
          if (Buffer.byteLength(code) < policy.assistantCodeBytes) continue
          parts.push(block.text.slice(cursor, start), replace(code, start, {
            kind: 'assistant-code', language,
            symbolsOrIntent: /^[ \t]*(?:(?:export|async) +)*(?:def|class|function|fn|func) +([\w$]{1,64})\b/mu.exec(code)?.[1]
              ?? 'Assistant code block',
          }))
          cursor = end
        }
        if (!cursor) return block
        return Object.freeze({ ...block, text: parts.join('') + block.text.slice(cursor) })
      })
      if (before !== evictions.length) bySeq.set(seq, Object.freeze({ ...message, content: Object.freeze(content) }))
    }
  }
  return {
    messages: Object.freeze([...bySeq.values()]), bySeq,
    evictions: Object.freeze(evictions), evictionFingerprint: digest(JSON.stringify(evictions)),
  }
}
