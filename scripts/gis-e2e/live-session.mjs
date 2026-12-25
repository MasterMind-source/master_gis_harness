/** Read the private Web Session log for canonical calls and durable turn settlement. */
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {logPath} from '../../packages/session/session-persistence-jsonl/lib/types/format.js'

function jsonObject(text) {
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch (_invalidJson) { return null }
}

/** @param events - Complete event records from one private Session log. @param turnIndex - Native turn number.
 * @returns Calls with canonical names and structured arguments, Host results, and approval audit state.
 */
export function projectLiveTurn(events,turnIndex) {
  const calls = new Map(), approvals = new Map()
  let started = false, reason
  function record(toolCallId,name,input) {
    const args = jsonObject(input)
    const action = args?.action ?? (name.startsWith('gis.workflow.') ? name.split('.').at(-1) : undefined)
    calls.set(toolCallId,{toolCallId,name,arguments:args,...(typeof action === 'string' && {action})})
  }
  for (const {type,data} of events) {
    if (type === 'turn/start') started = data.turn === turnIndex
    if (!started) continue
    if (type === 'assistant/message') {
      for (const block of data.message.content) {
        if (block.type === 'tool-call' && !calls.has(block.id)) record(block.id,block.name,block.arguments)
      }
    }
    if (type === 'tool/call') record(data.callId,data.name,data.arguments)
    if (type === 'tool/result') {
      const {toolCallId,isError,content} = data.message
      const call = calls.get(toolCallId)
      if (call) {
        const text = content.filter(block=>block.type === 'text').map(block=>block.text)
        const receipt = text.map(jsonObject).find(Boolean)
        const code = data.error?.code ?? (isError && text[0]?.match(/^Error: ([A-Z][A-Z0-9_]{2,})(?=[\s:]|$)/u)?.[1])
        call.result = {isError:isError === true,...(code && {code}),...(receipt && {receipt})}
      }
    }
    if (type === 'approval/asked') approvals.set(data.id,{...data})
    if (type === 'approval/decided' && approvals.has(data.id)) approvals.get(data.id).outcome = data.outcome
    if (type === 'turn/end') {
      reason = data.reason.kind
      break
    }
  }
  const toolCalls = [...calls.values()], approvalRequests = [...approvals.values()]
  return {settled:reason === 'completed',reason,toolCalls,approvals:approvalRequests,
    pendingToolCalls:toolCalls.filter(call=>!call.result).length,pendingApprovals:approvalRequests.filter(approval=>!approval.outcome).length}
}

/** @param root - Private Web launch root. @param cursor - Session ID and native turn number.
 * @returns Native state, or undefined while the Session log has yet to materialize.
 */
export async function readLiveTurn(root,{sessionId,turnIndex}) {
  const cwd = join(root,'work')
  const path = logPath(join(root,'home','sessions'),cwd,sessionId,'none')
  let text
  try { text = await readFile(path,'utf8') }
  catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  const lines = text.split('\n')
  lines.pop() // A concurrent append may still be writing the final record.
  if (!lines.length) return
  const {id,cwd:loggedCwd,type} = JSON.parse(lines.shift())
  if (type !== 'session' || id !== sessionId || loggedCwd !== cwd) throw new Error('SESSION_LOG_IDENTITY')
  return projectLiveTurn(lines.map(line=>JSON.parse(line)),turnIndex)
}

/** @param previous - Last turn cursor. @param next - Requested turn cursor with explicit Session 2 marker.
 * @param options - Launch grant and observed prior provider, Session, and ledger state.
 * @returns Evidence for a permitted Session 2 transition, or undefined for a turn in the current Session.
 */
export function sessionTransition(previous,next,{enabled,reply,native,pending}) {
  if (!previous || previous.sessionId === next.sessionId) {
    if (next.session2 || next.turnIndex !== (previous?.turnIndex ?? 0)+1 || (previous && !reply) || pending) {
      throw new Error('TURN_CURSOR')
    }
    return
  }
  if (!enabled || next.session2 !== true || previous.sessionNumber === 2 || next.turnIndex !== 1 ||
      !reply || native?.settled !== true || native.pendingToolCalls !== 0 || native.pendingApprovals !== 0 || pending !== 0) {
    throw new Error('SESSION_2_ENTRY')
  }
  return {previousSessionId:previous.sessionId,sessionId:next.sessionId,turnIndex:1,sameInstance:true,priorTurnSettled:true,
    pendingToolCalls:0,pendingApprovals:0,pendingRequests:0}
}
