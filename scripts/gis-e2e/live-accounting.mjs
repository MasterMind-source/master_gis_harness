/** Pricing, batch spending caps and final ledger counter validation. */
import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createPrivateFile, privatePrincipal } from '../../packages/gis/launcher-core/lib/types/common.js'
import { reservation } from '../../packages/gis/launcher-core/lib/types/ledger.js'
import { resolveModelRate } from '../../packages/gis/launcher-core/lib/types/pricing.js'
import { verifiedMode } from './live-options.mjs'

/** USD billionths for the serial deepseek-flash matrix. */
export const MATRIX_BUDGET = Object.freeze({total:3_000_000_000,launch:1_174_405_120,floor:293_601_280})
const budgetError = ()=>Object.assign(new Error('BUDGET'),{code:'BUDGET'})

/** Resolve test units by default, or bind the model to the launcher's versioned tariff.
 * @param env - Optional operator rates, V14 opt-in and cap.
 * @param model - Required exact model ID for the offline USD table.
 * @returns Integer tariff and finite or unlimited cap.
 */
export function accounting(env, model) {
  const {GIS_E2E_INPUT_RATE:input, GIS_E2E_OUTPUT_RATE:output, GIS_E2E_BUDGET_CAP:cap} = env
  const priced = input !== undefined || output !== undefined
  if (priced && (cap === undefined || ![input,output].every(value=>/^[0-9]+$/u.test(value)))) {
    throw new Error('BUDGET')
  }
  const verified = verifiedMode(env)
  if (verified && priced) throw new Error('BUDGET')
  const rate = verified ? resolveModelRate(model)
    : {context:1048576,input:priced ? Number(input) : 1,output:priced ? Number(output) : 2}
  const ceiling = 4 * reservation(rate)
  const budgetCap = cap === undefined ? ceiling : cap === '' || cap === null ? null : Number(cap)
  if (verified && (budgetCap === null || budgetCap < reservation(rate))) throw budgetError()
  if (budgetCap !== null && (!Number.isSafeInteger(budgetCap) || budgetCap < 0 || budgetCap > ceiling ||
      (cap !== undefined && String(budgetCap) !== cap))) throw new Error('BUDGET')
  return {rate,budgetCap}
}

/** @param usage - Final proxy counters. @param cap - Budget supplied to this proxy, or null if unlimited. */
export function checkUsage(usage,cap) {
  const counts = ['committed','pending','promptTokens','completionTokens','totalTokens','requests','overruns']
  if ((cap !== null && (!Number.isSafeInteger(cap) || cap < 0)) ||
      usage?.failed !== false || usage.overruns !== 0 || usage.pending !== 0 || usage.budgetCap !== cap ||
      counts.some(key=>!Number.isSafeInteger(usage[key]) || usage[key] < 0) ||
      usage.totalTokens !== usage.promptTokens + usage.completionTokens ||
      (cap !== null && usage.committed > cap)) throw budgetError()
}

function withMatrix(path,create,action) {
  try {
    if (!isAbsolute(path) || resolve(path) !== path || realpathSync(dirname(path)) !== dirname(path)) throw budgetError()
    privatePrincipal(dirname(path),'directory','BUDGET')
    if (create) createPrivateFile(path,'')
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      if (suffix && !lstatSync(path+suffix,{throwIfNoEntry:false})) continue
      privatePrincipal(path+suffix,'file','BUDGET')
    }
    const db = new DatabaseSync(path)
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL')
      return action(db)
    } finally { db.close() }
  } catch (_unsafeOrUnavailableLedger) { throw budgetError() }
}

/** @param path - New SQLite file in the private batch directory. Existing budgets cannot be reset. */
export function initializeMatrixBudget(path) {
  withMatrix(path,true,db=>db.exec(`
    CREATE TABLE matrix (id INTEGER PRIMARY KEY CHECK(id=1), committed INTEGER NOT NULL
      CHECK(committed BETWEEN 0 AND ${MATRIX_BUDGET.total}), active TEXT) STRICT;
    INSERT INTO matrix VALUES (1,0,NULL)`))
}

/** @param path - Initialized batch file.
 * @returns Settled total and remaining USD billionths. An unfinished or unknown launch blocks reads.
 */
export function matrixBudget(path) {
  return withMatrix(path,false,db=>{
    const row = db.prepare('SELECT committed FROM matrix WHERE id=1 AND active IS NULL').get()
    if (!Number.isSafeInteger(row?.committed) || row.committed < 0 || row.committed > MATRIX_BUDGET.total) throw budgetError()
    return {committed:row.committed,remaining:MATRIX_BUDGET.total-row.committed}
  })
}

/** @param path - Initialized private batch file, outside the scenario.
 * @param root - Canonical scenario directory. @param limit - Optional tighter operator ceiling.
 * @returns The per-launch cap and a single settlement accepting ledger.json. A crash or uncertain debit
 * leaves the claim in SQLite until the operator reconciles the batch.
 */
export function reserveMatrixLaunch(path,root,limit = MATRIX_BUDGET.launch) {
  if (!Number.isSafeInteger(limit) || limit < MATRIX_BUDGET.floor || limit > MATRIX_BUDGET.launch ||
      realpathSync(root) !== root || path === root || path.startsWith(root+sep)) throw budgetError()
  const rate = resolveModelRate('deepseek-flash')
  if (reservation(rate) !== MATRIX_BUDGET.floor) throw budgetError()
  const id = randomUUID()
  const {remaining,committed} = matrixBudget(path)
  if (remaining < MATRIX_BUDGET.floor) throw budgetError()
  const budgetCap = Math.min(remaining,limit)
  withMatrix(path,false,db=>{
    if (db.prepare('UPDATE matrix SET active=? WHERE id=1 AND active IS NULL AND committed=?')
      .run(id,committed).changes !== 1) throw budgetError()
  })
  let finished = false
  return {budgetCap,settle(ledger) {
    if (finished || !ledger) throw budgetError()
    finished = true
    const {usage,rows} = ledger
    checkUsage(usage,budgetCap)
    if (!Array.isArray(rows) || rows.length !== usage.requests) throw budgetError()
    let prompt = 0, completion = 0
    const seen = new Set()
    for (const row of rows) {
      if (row?.status !== 'settled' || row.reserved !== MATRIX_BUDGET.floor ||
          row.model !== 'deepseek-flash' || typeof row.requestId !== 'string' ||
          !row.requestId || seen.has(row.requestId) ||
          ![row.promptTokens,row.completionTokens,row.totalTokens].every(n=>Number.isSafeInteger(n) && n >= 0) ||
          row.totalTokens !== row.promptTokens + row.completionTokens || row.totalTokens > rate.context ||
          row.estimatedCost !== row.promptTokens*rate.input + row.completionTokens*rate.output) throw budgetError()
      seen.add(row.requestId)
      prompt += row.promptTokens
      completion += row.completionTokens
    }
    if (prompt !== usage.promptTokens || completion !== usage.completionTokens ||
        usage.committed !== prompt*rate.input + completion*rate.output) throw budgetError()
    withMatrix(path,false,db=>{
      if (db.prepare('UPDATE matrix SET committed=committed+?,active=NULL WHERE id=1 AND active=? AND committed=?')
        .run(usage.committed,id,committed).changes !== 1) throw budgetError()
    })
  }}
}
