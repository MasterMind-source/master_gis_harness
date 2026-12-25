/** Match completed turns against both the committed tool audit trail and the surviving message surface. */
import type { Message, ToolCallBlock, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { HistoricalInvalidation } from './historical-payload.ts'
import type { SessionEvent, SessionSeq } from './types.ts'

interface Call {
  block: ToolCallBlock
  step: number
  started?: SessionSeq
  answered?: boolean
  snapshot?: string
  invalid?: HistoricalInvalidation
}

interface Turn {
  turn: number
  calls: Map<ToolCallId, Call>
  nodes: SessionSeq[]
  questions: Set<string>
  pending: Map<string, SessionSeq>
  approvals: Map<string, SessionSeq>
  protected: boolean
  failed: boolean
}

type RecordValue = Record<string, unknown>

function record(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined
}

function objectJson(text: string): RecordValue | undefined {
  if (!text.trimStart().startsWith('{')) return undefined
  try {
    return record(JSON.parse(text))
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
}

function verbatim(message: Message): boolean {
  if (message.source.kind !== 'user') return false
  return message.content.some(block => block.type === 'text' && (
    /逐[字行句段]|原[文样码]|完整(?:代码|脚本|源码)|全文|一字不|照抄/iu.test(block.text)
    || /\b(?:verbatim|word[ -]for[ -]word|line[ -]by[ -]line|unabridged)\b/iu.test(block.text)
    || /\b(?:exact|original|full) (?:source|code|text|script|output|arguments)\b/iu.test(block.text)
  ))
}

function pendingApproval(value: RecordValue): boolean {
  const status = value.approvalStatus ?? value.state ?? value.status
  return value.pendingApproval === true || value.approvalPending === true || value.approval === 'pending'
    || value.approvalStatus === 'pending'
    || typeof status === 'string' && /^(?:(?:awaiting|pending)[ _-]?approval|approval[ _-]?(?:pending|required))$/iu.test(status)
}

function approvalKey(value: RecordValue): string | undefined {
  const parts = ['runId', 'revision', 'graphDigest', 'paramsDigest', 'assetSnapshotDigest', 'budgetDigest']
    .map(key => value[key])
  if (!parts.every((part, index) => index === 1 ? Number.isSafeInteger(part) : typeof part === 'string' && part.length)) return
  return JSON.stringify(parts)
}

function receipt(turn: Turn, call: Call, seq: SessionSeq, value: RecordValue, revoked: Set<string>): void {
  const evidence = record(value.readback) ?? value
  const state = evidence.state ?? evidence.status ?? value.status
  if (value.success === false || value.ok === false || evidence.accepted === false || evidence.success === false
    || typeof state === 'string' && /^(?:failed|error|rejected|cancelled)$/iu.test(state)) turn.failed = true
  if (pendingApproval(value) || pendingApproval(evidence)) {
    const key = approvalKey(evidence)
    if (key) turn.pending.set(key, seq)
    else turn.protected = true
  }
  if (call.block.name === 'gis.workflow.approve' && value.success === true && state === 'ready') {
    const key = approvalKey(evidence)
    if (key) turn.approvals.set(key, seq)
  }
  if (typeof evidence.snapshot_id === 'string') call.snapshot = evidence.snapshot_id
  if (value.revoked === true || evidence.revoked === true) {
    call.invalid = 'revoked'
    if (call.snapshot) revoked.add(call.snapshot)
  } else if (value.invalidated === true || evidence.invalidated === true) call.invalid = 'invalidated'
  else if (value.readable === false || evidence.readable === false) call.invalid = 'unreadable'
}

function observeMessage(
  turn: Turn, event: SessionEvent<'assistant/message' | 'tool/result'>, message: Message | undefined,
  revoked: Set<string>,
): void {
  if (event.surfaceOp !== 'append') return
  if (event.data.turn !== turn.turn || !message) turn.protected = true
  turn.nodes.push(event.seq)
  const { step } = event.data
  if (event.type === 'assistant/message') {
    if (event.data.interrupted) turn.failed = true
    if (message !== event.data.message) turn.protected = true
    for (const block of event.data.message.content) {
      if (block.type !== 'tool-call') continue
      const args = objectJson(block.arguments)
      if (!args || !block.id || turn.calls.has(block.id) || pendingApproval(args)) turn.protected = true
      const call: Call = { block, step }
      if (typeof args?.snapshot_id === 'string') call.snapshot = args.snapshot_id
      turn.calls.set(block.id, call)
    }
    return
  }
  const result = event.data.message
  const call = turn.calls.get(result.toolCallId)
  if (result.isError || event.data.error || (message?.role === 'tool' && message.isError)) turn.failed = true
  // Compaction can hide a revocation receipt. Its audit evidence still invalidates older references.
  if (message?.role !== 'tool' || message.toolCallId !== result.toolCallId) turn.protected = true
  if (!call || call.step !== step || call.started === undefined || call.answered
    || (event.sourceEventSeqs && !event.sourceEventSeqs.includes(call.started))) {
    turn.protected = true
    return
  }
  call.answered = true
  const meta = record(event.data.meta)
  if (meta && pendingApproval(meta)) turn.protected = true
  for (const block of result.content) {
    const data = block.type === 'text' && objectJson(block.text)
    if (data) receipt(turn, call, event.seq, data, revoked)
  }
}

/** Pending questions are plugin-owned records. Only the audited one-shot decision settles an ask. */
function approval(turn: Turn, type: string, data: unknown): void {
  if (type !== 'approval/asked' && type !== 'approval/decided') return
  const value = record(data)
  if (typeof value?.id !== 'string') turn.protected = true
  else if (type === 'approval/asked') turn.questions.add(value.id)
  else if (value.outcome !== 'allowed-once' || !turn.questions.delete(value.id)) turn.protected = true
}

/** A fully paired turn with all of its model-visible calls and results still present. */
interface HistoricalTurn {
  readonly completedSeq: SessionSeq
  readonly calls: ReadonlyMap<ToolCallId, Call>
}

/**
 * Select fully settled payloads without losing revoked snapshot identities.
 * @param events - complete, committed log prefix.
 * @param visible - current projected messages by original sequence.
 * @param protectedTurns - extra editing, recovery or review turns pinned by the caller.
 * @returns eligible nodes and logged snapshot revocations. An open verbatim request pins all earlier content.
 */
export function historicalTurns(
  events: readonly SessionEvent[], visible: ReadonlyMap<SessionSeq, Message>, protectedTurns?: ReadonlySet<number>,
): { eligible: ReadonlyMap<SessionSeq, HistoricalTurn>; revoked: ReadonlySet<string> } {
  const eligible = new Map<SessionSeq, HistoricalTurn>()
  const revoked = new Set<string>()
  const approved = new Map<string, SessionSeq>()
  const completed: { turn: Turn; completedSeq: SessionSeq }[] = []
  let current: Turn | undefined
  let recovering = false
  let inspecting = false
  for (const event of events) {
    if (event.type === 'turn/start') {
      current = {
        turn: event.data.turn, calls: new Map(), nodes: [], pending: new Map(), approvals: new Map(), questions: new Set(),
        failed: false, protected: recovering || !!protectedTurns?.has(event.data.turn),
      }
      inspecting = false
      continue
    }
    if (!current) continue
    switch (event.type) {
      case 'user/message':
        if (verbatim(event.data)) inspecting = true
        if (inspecting || (event.data.source.kind === 'user' && event.data.source.recoverTurn !== undefined)) {
          current.protected = true
        }
        break
      case 'assistant/attempt':
      case 'agent/request-error':
        current.failed = true
        break
      case 'assistant/message':
      case 'tool/result':
        observeMessage(current, event, visible.get(event.seq), revoked)
        break
      case 'tool/call': {
        const { callId, step, turn, name, arguments: args } = event.data
        const call = current.calls.get(callId)
        if (!call || call.started !== undefined || turn !== current.turn || call.step !== step
          || call.block.name !== name || call.block.arguments !== args) current.protected = true
        else call.started = event.seq
        break
      }
      case 'turn/end': {
        recovering = current.failed || event.data.reason.kind !== 'completed'
        if (!recovering && !current.protected && current.turn === event.data.turn && event.data.recoveredTurn === undefined
          && !current.questions.size && [...current.calls.values()].every(call => call.answered)) {
          completed.push({ turn: current, completedSeq: event.seq })
          for (const [key, seq] of current.approvals) approved.set(key, seq)
        }
        current = undefined
        inspecting = false
        break
      }
      default:
        // Other plugins do not change eligibility.
        approval(current, event.type, event.data)
    }
  }
  if (!inspecting) {
    for (const { turn, completedSeq } of completed) {
      if ([...turn.pending].some(([key, seq]) => (approved.get(key) ?? -1) <= seq)) continue
      const history = { completedSeq, calls: turn.calls }
      for (const seq of turn.nodes) eligible.set(seq, history)
    }
  }
  return { eligible, revoked }
}
