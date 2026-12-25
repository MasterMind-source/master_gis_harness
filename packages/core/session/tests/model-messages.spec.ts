import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  createAssistantMessage, createToolResultMessage, createUserMessage, ToolCallId,
  type ContentBlock, type ToolCallBlock,
} from '@deepseek-ai/dsh-llm'
import {
  DEFAULT_HISTORICAL_CODE_POLICY, projectModelMessages, readBackHistoricalPayload,
  resolveHistoricalCodePolicy, Session, SessionId, SessionSeq, type SessionEvent,
} from '../src/index.ts'

const large = '测量数据'.repeat(500)
const fence = `\`\`\`python\nprint("${large}")\n\`\`\``
const code = { type: 'text', text: `Before\n${fence}\nAfter` } as const
const append = { surfaceOp: 'append' } as const
const session = () => Session.create(SessionId('model-history'))

function call(name: string, args: object = {}): ToolCallBlock {
  return { type: 'tool-call', name, id: ToolCallId(`id-${name}`), arguments: JSON.stringify(args) }
}

function begin(log: Session, content: ContentBlock[], turn = 1, prompt = 'Generate a script', recoverTurn?: number) {
  log.append('turn/start', { turn })
  log.append('step/start', { turn, step: 1 })
  log.append('user/message', createUserMessage({
    content: [{ type: 'text', text: prompt }], source: { kind: 'user', ...(recoverTurn !== undefined && { recoverTurn }) },
  }), append)
  return log.append('assistant/message', {
    turn, step: 1, stream: [],
    message: createAssistantMessage({ source: { provider: 'deepseek', model: 'test' }, content }),
  }, append)
}

function start(log: Session, block: ToolCallBlock, turn = 1) {
  return log.append('tool/call', { turn, step: 1, name: block.name, callId: block.id, arguments: block.arguments })
}

function answer(log: Session, block: ToolCallBlock, output: object, turn = 1, isError = false) {
  const source = start(log, block, turn)
  return log.append('tool/result', {
    turn, step: 1, message: createToolResultMessage({
      callId: block.id, content: [{ type: 'text', text: JSON.stringify(output) }], isError,
    }), meta: { producerReceipt: 'original' },
  }, { ...append, sourceEventSeqs: [source.seq] })
}

function close(log: Session, turn = 1) {
  log.append('step/end', { turn, step: 1 })
  return log.append('turn/end', { turn, reason: { kind: 'completed' } })
}

describe('model history', () => {
  it('replaces heavy paired fragments in place only after completion, with replayable prices and audit evidence', () => {
    const log = session()
    const extension = call('gis_extension_author', { candidate: { files: [{ name: 'main.py', text: large }] } })
    const workflow = call('gis.workflow.validate', { workflow: { nodes: [{ params: { csv: large } }] } })
    const run = call('geoai.run_python', { script: large, nonce: 'one-use' })
    const vision = call('geoai.scaffold_vision')
    const tabular = call('geoai.scaffold_tabular')
    const operator = call('gis_extension_run_operator')
    const decode = call('gis_format_decode')
    const csv = call('gis_csv_import', { rows: [large] })
    const other = call('unrelated', { text: large })
    const tools = [extension, workflow, run, vision, tabular, operator, decode, csv, other]
    const assistant = begin(log, [{ type: 'reasoning', text: 'thinking' }, code, ...tools])
    const outputs = [
      { success: true }, { ok: true }, { success: true }, { plan: { cpuPrep: { script: large } } },
      { plan: { script: large } }, { value: large }, { files: [large] }, {}, { text: large },
    ]
    const results = tools.map((tool, i) => answer(log, tool, outputs[i]!))
    const open = log.projectModelMessages()
    expect(open.evictions).toEqual([])
    expect(open.messages).toEqual(log.deriveMessages())
    const end = close(log)
    const events = log.snapshotEvents()
    const before = JSON.stringify(events)
    const original = log.deriveMessages()
    const projected = log.projectModelMessages()
    const { messages, evictions, bySeq, evictionFingerprint } = projected
    expect(evictionFingerprint).not.toEqual(open.evictionFingerprint)
    expect(evictions.map(item => item.handle.kind)).toEqual([
      'assistant-code', 'extension-source', 'workflow-arguments', 'geoai-script', 'workflow-arguments',
      'geoai-script', 'geoai-script', 'tool-output', 'tool-output',
    ])
    expect(messages.map(m => [m.id, m.role, m.source, m.content.map(b => b.type)])).toEqual(
      original.map(m => [m.id, m.role, m.source, m.content.map(b => b.type)]))
    const blocks = bySeq.get(assistant.seq)!.content
    expect(blocks[0]).toBe(assistant.data.message.content[0])
    expect(blocks[1]).toEqual({ type: 'text', text: `Before\n${JSON.stringify(evictions[0]!.handle)}\nAfter` })
    expect(blocks.at(-1)).toBe(assistant.data.message.content.at(-1))
    expect(messages.at(-1)).toBe(original.at(-1))
    for (const [i, tool] of tools.entries()) {
      const block = blocks[i + 2]!
      expect(block).toMatchObject({ type: 'tool-call', name: tool.name, id: tool.id })
      if (block.type !== 'tool-call') throw new Error('missing call')
      expect(JSON.parse(block.arguments)).toBeTypeOf('object')
      expect(bySeq.get(results[i]!.seq)).toMatchObject({ role: 'tool', toolCallId: tool.id })
    }
    const payloads = [fence, extension.arguments, workflow.arguments, run.arguments, csv.arguments,
      ...outputs.slice(3, 7).map(value => JSON.stringify(value))]
    for (const [index, eviction] of evictions.entries()) {
      const payload = payloads[index]!
      expect(eviction.completedSeq).toBe(end.seq)
      expect(eviction.handle).toMatchObject({
        valid: true, executionAuthorized: false, requiresReadBack: true,
        sha256: createHash('sha256').update(payload).digest('hex'),
      })
      const { language, symbolsOrIntent, outputSummary, relativePath, readBackRef } = eviction.handle
      for (const field of [language, symbolsOrIntent, outputSummary, readBackRef]) expect(field).toBeTypeOf('string')
      expect(relativePath).toMatch(/^events\//u)
      expect(readBackHistoricalPayload(eviction, seq => events[seq])).toEqual({ ok: true, payload })
      const block = bySeq.get(eviction.seq)!.content[eviction.blockIndex]!
      expect(Object.isFrozen(block)).toBe(true)
      expect(JSON.stringify(block)).not.toContain(large)
      expect(JSON.stringify(block)).not.toContain('one-use')
    }
    expect(projectModelMessages(events)).toEqual(projected)
    expect(Session.create(log.id, [...events]).projectModelMessages()).toEqual(projected)
    expect(log.deriveMessages()).toEqual(original)
    expect(JSON.stringify(log.snapshotEvents())).toBe(before)
    expect(events.filter(event => event.type === 'tool/result')).toHaveLength(tools.length)
    expect(results[5]!.data.meta).toEqual({ producerReceipt: 'original' })
    begin(log, [code], 2)
    expect(log.projectModelMessages().evictionFingerprint).toBe(evictionFingerprint)
    expect(log.projectModelMessages().messages.at(-1)).toBe(log.deriveMessages().at(-1))
  })

  it('keeps small, incomplete and disabled fragments, counting exact UTF-8 bytes across multiple fences', () => {
    const log = session()
    const first = '~~~js\n测\n~~~'
    const second = '~~~js\n量\n~~~'
    const text = first + '\n~~~\na\n~~~\n' + second + '\n~~~\n' + large
    begin(log, [{ type: 'text', text }])
    close(log)
    const bytes = Buffer.byteLength(first)
    const project = (assistantCodeBytes: number | false) => log.projectModelMessages({ historicalCodePolicy: { assistantCodeBytes } })
    expect(project(bytes).evictions.map(({ start }) => start)).toEqual([0, text.indexOf(second)])
    expect(project(bytes + 1).evictions).toEqual([])
    expect(project(false).evictions).toEqual([])
    expect(log.projectModelMessages({ historicalCodePolicy: { enabled: false, assistantCodeBytes: 1 } }).evictions).toEqual([])
  })

  it.each(['missing call', 'missing result', 'duplicate call', 'duplicate result', 'different step',
    'different name', 'different arguments', 'malformed JSON', 'array arguments', 'wrong id'])('pins a whole turn with %s', (problem) => {
    const log = session()
    const tool = call('gis.workflow.validate', { workflow: large })
    if (problem === 'malformed JSON') tool.arguments = '{'
    if (problem === 'array arguments') tool.arguments = '[]'
    begin(log, [code, tool])
    if (problem !== 'missing call') start(log, {
      ...tool, ...(problem === 'different name' && { name: 'other' }),
      ...(problem === 'different arguments' && { arguments: '{}' }),
    })
    if (problem === 'duplicate call') start(log, tool)
    const result = () => log.append('tool/result', {
      turn: 1, step: problem === 'different step' ? 2 : 1,
      message: createToolResultMessage({ callId: problem === 'wrong id' ? ToolCallId('wrong') : tool.id, content: [], isError: false }),
    }, append)
    if (problem !== 'missing result') result()
    if (problem === 'duplicate result') result()
    close(log)
    expect(log.projectModelMessages().messages).toEqual(log.deriveMessages())
  })

  it.each(['failed', 'receipt failure', 'recovery', 'pending', 'review', 'not completed'])('preserves %s turns', (reason) => {
    const log = session()
    const tool = call('gis_extension_author', { source: large })
    begin(log, [code, tool], 1, reason === 'review' ? '请逐行分析源代码' : 'Continue', reason === 'recovery' ? 0 : undefined)
    answer(log, tool, { success: reason !== 'receipt failure', pendingApproval: reason === 'pending' }, 1, reason === 'failed')
    if (reason === 'not completed') log.append('turn/end', { turn: 1, reason: { kind: 'interrupted' } })
    else close(log)
    if (reason === 'failed') {
      begin(log, [code], 2, 'Fix the error')
      close(log, 2)
    }
    expect(log.projectModelMessages().evictions).toEqual([])
  })

  it('restores prior code for active inspection and allows explicit caller protections', () => {
    const log = session()
    begin(log, [code])
    close(log)
    expect(log.projectModelMessages({ protectedTurns: new Set([1]) }).evictions).toEqual([])
    expect(log.projectModelMessages({ verbatim: true }).evictions).toEqual([])
    begin(log, [code], 2, 'Inspect the prior script verbatim')
    expect(log.projectModelMessages().messages).toEqual(log.deriveMessages())
    close(log, 2)
    expect(log.projectModelMessages().evictions.map(e => e.turn)).toEqual([1])
  })

  it('requires matching approval evidence for pending workflow input', () => {
    const log = session()
    const create = call('gis.workflow.create', { workflow: large })
    const review = { runId: 'r', revision: 1, graphDigest: 'a', paramsDigest: 'b', assetSnapshotDigest: 'c', budgetDigest: 'd' }
    begin(log, [create])
    answer(log, create, { success: true, readback: { ...review, state: 'awaiting_approval' } })
    close(log)
    for (const turn of [2, 3]) {
      expect(log.projectModelMessages().evictions).toEqual([])
      const approve = call('gis.workflow.approve')
      begin(log, [approve], turn)
      answer(log, approve, { success: true, readback: { ...review, state: 'ready', budgetDigest: turn === 2 ? 'x' : 'd' } }, turn)
      close(log, turn)
    }
    expect(log.projectModelMessages().evictions).toHaveLength(1)
  })

  it.each(['revoked', 'invalidated', 'unreadable', 'missing', 'exception', 'explicit'] as const)(
    'retires a handle after %s without a caller-supplied invalidation map', (reason) => {
      const log = session()
      const message = begin(log, [code, code])
      close(log)
      const before = log.snapshotEvents()
      const initial = log.projectModelMessages()
      const eviction = initial.evictions[0]!
      if (reason === 'explicit') log.invalidateHistoricalPayload(eviction.handle.readBackRef)
      else expect(readBackHistoricalPayload(eviction, () => {
        if (reason === 'exception') throw new Error('private')
        return reason === 'missing' ? undefined : reason
      }).ok).toBe(false)
      const expected = reason === 'explicit' ? 'invalidated' : ['missing', 'exception'].includes(reason) ? 'unreadable' : reason
      const next = log.projectModelMessages()
      expect(next.evictionFingerprint).not.toBe(initial.evictionFingerprint)
      expect(next.evictions[0]!.handle).toMatchObject({
        valid: false, invalidReason: expected, requiresReadBack: true, executionAuthorized: false,
      })
      expect(next.bySeq.get(message.seq)?.content[0]).toHaveProperty('text', expect.stringContaining('"valid":false'))
      expect(next.evictions[1]!.handle.valid).toBe(true)
      const read = vi.fn(() => message)
      for (const item of [eviction, next.evictions[0]!]) expect(readBackHistoricalPayload(item, read).ok).toBe(false)
      expect(read).not.toHaveBeenCalled()
      expect(log.projectModelMessages().evictionFingerprint).toBe(next.evictionFingerprint)
      expect(log.snapshotEvents()).toEqual(before)
      expect(Session.create(log.id, before).projectModelMessages().evictions[0]!.handle.valid).toBe(true)
    })

  it('keeps explicit revocations on subsequent projections and older read-back descriptors', () => {
    const log = session()
    const message = begin(log, [code])
    close(log)
    const eviction = log.projectModelMessages().evictions[0]!
    const ref = eviction.handle.readBackRef
    log.projectModelMessages({ invalidations: new Map([[ref, 'revoked']]) })
    expect(log.projectModelMessages().evictions[0]!.handle).toMatchObject({ valid: false, invalidReason: 'revoked' })
    expect(readBackHistoricalPayload(eviction, () => message)).toMatchObject({ ok: false, handle: { invalidReason: 'revoked' } })
  })

  it('invalidates on logged revocation and changed bytes', () => {
    const log = session()
    const operator = call('gis_extension_run_operator')
    begin(log, [operator])
    const result = answer(log, operator, { snapshot_id: 'snapshot', value: large })
    close(log)
    const original = log.projectModelMessages()
    const eviction = original.evictions[0]!
    const changed = structuredClone(result)
    changed.data.message = createToolResultMessage({
      callId: operator.id, content: [{ type: 'text', text: JSON.stringify({ snapshot_id: 'snapshot', value: large.replace('测', '量') }) }],
      isError: false,
    })
    expect(readBackHistoricalPayload(eviction, () => changed)).toMatchObject({ ok: false, handle: { invalidReason: 'digest-mismatch' } })
    expect(log.projectModelMessages().evictions[0]!.handle).toMatchObject({ valid: false, invalidReason: 'digest-mismatch' })
    expect(log.projectModelMessages().evictionFingerprint).not.toEqual(original.evictionFingerprint)
    const revoke = call('gis_extension_manage', { action: 'revoke' })
    const request = begin(log, [revoke], 2)
    const receipt = answer(log, revoke, { readback: { revoked: true, snapshot_id: 'snapshot' } }, 2)
    expect(log.projectModelMessages().evictions[0]!.handle).toMatchObject({ valid: false, invalidReason: 'revoked' })
    close(log, 2)
    log.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'summary' }] }), {
      surfaceOp: { op: 'replace', startSeq: request.seq, endSeq: receipt.seq }, sourceEventSeqs: [request.seq, receipt.seq],
    })
    const compacted = log.projectModelMessages()
    expect(compacted.bySeq.has(receipt.seq)).toBe(false)
    expect(compacted.evictions[0]!.handle).toMatchObject({ valid: false, invalidReason: 'revoked' })
    expect(projectModelMessages(log.snapshotEvents())).toEqual(compacted)
  })

  it('pins unresolved audit questions and keeps replacement nodes authoritative', () => {
    const log = session()
    const source = begin(log, [code])
    const end = close(log)
    const events = log.snapshotEvents().slice(0, -1)
    const question = { type: 'approval/asked', data: { id: 'review', toolName: 'test' }, time: 0, seq: end.seq }
    const pending = [...events, question, { ...end, seq: SessionSeq(end.seq + 1) }] as SessionEvent[]
    expect(projectModelMessages(pending).evictions).toEqual([])
    log.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'summary' }] }), {
      surfaceOp: { op: 'replace', startSeq: source.seq, endSeq: source.seq }, sourceEventSeqs: [source.seq],
    })
    expect(log.projectModelMessages().evictions).toEqual([])
    expect(log.projectModelMessages().messages).toEqual(log.deriveMessages())
  })

  it('rejects unknown or unsafe policy values before projection', () => {
    expect(resolveHistoricalCodePolicy()).toEqual(DEFAULT_HISTORICAL_CODE_POLICY)
    for (const input of [null, [], 'true', { enabled: 1 }, { unbounded: true }, { sourceBytes: true },
      { assistantCodeBytes: 0 }, { workflowBytes: -1 }, { toolOutputBytes: 1.5 }, { sourceBytes: Number.MAX_SAFE_INTEGER + 1 },
      { enabled: false, workflowBytes: Infinity }]) {
      expect(() => resolveHistoricalCodePolicy(input)).toThrow(/historicalCodePolicy/u)
    }
    expect(() => session().projectModelMessages({ historicalCodePolicy: { sourceBytes: NaN } })).toThrow(TypeError)
  })
})
