/** Private live evidence, including WAL correlation and binary secret scanning. */
import { readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Ledger } from '../../packages/gis/launcher-core/lib/types/ledger.js'
import { unverified } from './live-options.mjs'
import { readLiveTurn } from './live-session.mjs'
import { createSecretScanner } from './secret-scan.mjs'

/** @returns The live evidence directory, after checking the operator opted in to a file. */
export function liveEvidenceRoot() {
  if (!process.env.GIS_LAUNCHER_ENV_FILE?.trim()) throw unverified()
  if (!process.env.GIS_E2E_EVIDENCE) throw new Error('EVIDENCE')
  return resolve(process.env.GIS_E2E_EVIDENCE)
}

/** @param attempts - Exchanges in provider order. @param cursor - Session, index and request IDs seen at turn start.
 * @returns Newly admitted exchanges and the terminal provider reply for this turn, when present.
 */
export function webTurn(attempts,cursor) {
  const current = attempts.filter(a=>a.sessionId === cursor.sessionId && a.turnIndex === cursor.turnIndex &&
    a.requestId && !cursor.previous.has(a.requestId))
  const last = current.at(-1)
  return {attempts:current,reply:last?.status === 200 && last.stop === 'end_turn' ? last : undefined}
}

/** @param attempts - Ordered exchanges from one turn. @returns First Host outcome for each current call. */
export function toolOutcomes(attempts) {
  const history = new Set(attempts[0]?.results.map(result=>result.toolCallId))
  const calls = new Set(), outcomes = new Map()
  for (const attempt of attempts) {
    for (const {toolCallId,outcome} of attempt.results) {
      if (calls.has(toolCallId) && !outcomes.has(toolCallId)) outcomes.set(toolCallId,outcome)
    }
    for (const id of attempt.calls ?? []) if (!history.has(id)) calls.add(id)
  }
  return outcomes
}

/** @param turns - Started Web turn cursors. @param attempts - In-memory Web provider exchanges.
 * @param rows - Final proxy WAL rows. @param usage - Final ledger counters.
 * @returns Private Session evidence with canonical calls, structured arguments and Host receipts.
 */
export function sessionEvidence(turns,attempts,rows,usage) {
  const byId = new Map(rows.map(row=>[row.requestId,row]))
  if (byId.size !== rows.length || attempts.length !== rows.length || usage.requests !== rows.length) throw new Error('WAL_CORRELATION')
  const seen = new Set()
  for (const attempt of attempts) {
    const row = byId.get(attempt.requestId)
    if (!row || seen.has(attempt.requestId) || row.sessionId !== attempt.sessionId ||
        ![row.inlineImageCount,row.inlineImageBytes].every(n=>Number.isSafeInteger(n) && n >= 0)) throw new Error('WAL_CORRELATION')
    seen.add(attempt.requestId)
  }
  return {sessionId:turns[0]?.sessionId ?? null,usage,turns:turns.map(cursor=>{
    const current = webTurn(attempts,cursor).attempts
    const outcomes = toolOutcomes(current)
    const {native,transition,spatialDbGrant} = cursor
    const calls = new Map(native?.toolCalls.map(call=>[call.toolCallId,call]))
    const requests = current.map(attempt=>{
      const {requestId,status,promptTokens,completionTokens,totalTokens,estimatedCost,inlineImageCount,inlineImageBytes} = byId.get(attempt.requestId)
      return {requestId,toolCalls:[...new Set(attempt.calls)].map(toolCallId=>{
        const call = calls.get(toolCallId)
        return {toolCallId,outcome:outcomes.get(toolCallId) ?? null,
          ...(call && {name:call.name,action:call.action,arguments:call.arguments})}
      }),
        usage:{status,promptTokens,completionTokens,totalTokens,estimatedCost},inlineImageCount,inlineImageBytes}
    })
    return {turnIndex:cursor.turnIndex,requests,
      ...(cursor.sessionNumber === 2 && {sessionId:cursor.sessionId}),
      ...(transition && {sessionEntry:transition}),
      ...(spatialDbGrant && {spatialDbGrant}),
      ...(native && {native:{settled:native.settled,reason:native.reason,toolCalls:native.toolCalls,
        pendingToolCalls:native.pendingToolCalls,pendingApprovals:native.pendingApprovals}})}
  })}
}

/**
 * @param root - Private launch root.
 * @param name - Evidence filename inside the launch root.
 * @param data - JSON evidence.
 * @returns Completion of the private evidence write.
 */
export function saveEvidence(root,name,data) {
  return writeFile(join(root,name),JSON.stringify(data,null,2)+'\n',{mode:0o600})
}

/** @param root - Private launch root. @param state - Final proxy usage, turn observations and Web exit after shutdown. */
export async function saveLedgerEvidence(root,{mode,final,webExit,attempts,turns}) {
  const usage = {...Ledger.history(join(root,'host'),final.budgetCap),failed:final.failed}
  const db = new DatabaseSync(join(root,'host/usage.sqlite'),{readOnly:true})
  try {
    const rows = db.prepare(mode === 'web' ?
      'SELECT requestId,instanceId,model,status,reserved,promptTokens,completionTokens,totalTokens,estimatedCost,createdAt,sessionId,inlineImageCount,inlineImageBytes FROM requests ORDER BY rowid' :
      'SELECT requestId,instanceId,model,status,promptTokens,completionTokens,totalTokens FROM requests ORDER BY rowid').all()
    await saveEvidence(root,'ledger.json',{journal:db.prepare('PRAGMA journal_mode').get().journal_mode,usage,rows,...webExit})
    if (mode === 'web') {
      await saveEvidence(root,'attempts.json',attempts.map(({requestId,sessionId,turnIndex,bodySha256,status,stop,latencyMs})=>
        ({requestId,sessionId,turnIndex,bodySha256,status,stop,latencyMs})))
      for (const cursor of turns) cursor.native = await readLiveTurn(root,cursor)
      await saveEvidence(root,'session.json',sessionEvidence(turns,attempts,rows,usage))
    }
  } finally { db.close() }
}

/** @param root - Private launch root. @param secrets - Credential paths, keys and tokens observed by the proxy. */
export async function scan(root,secrets) {
  if (!secrets.size) return
  const containsSecret = createSecretScanner(secrets)
  let files = 0, hits = 0
  for (const item of await readdir(root,{recursive:true,withFileTypes:true})) {
    if (item.isDirectory()) continue
    if (!item.isFile()) throw new Error('SCAN_SOURCE')
    files++
    if (await containsSecret(join(item.parentPath,item.name))) hits++
  }
  await saveEvidence(root,'scan.json',{files,hits})
  if (hits) throw new Error('LEAK')
}
