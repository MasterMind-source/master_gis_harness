/** Private live evidence, including WAL correlation and binary secret scanning. */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { lstatSync, realpathSync } from 'node:fs'
import { readdir, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createPrivateFile, privatePrincipal, readPrivate } from '../../packages/gis/launcher-core/lib/types/common.js'
import { credentials, requireCredential } from '../../packages/gis/launcher-core/lib/types/credentials.js'
import { Ledger } from '../../packages/gis/launcher-core/lib/types/ledger.js'
import { checkUsage, MATRIX_BUDGET, matrixBudget } from './live-accounting.mjs'
import { deploymentEnv, identifier, invalidBrokerPath, liveProfile, unverified } from './live-options.mjs'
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
      // A nested image critique has its own request ID outside the assistant turn.
      const images = new Set(rows.filter(row=>row.inlineImageCount > 0).map(row=>row.requestId))
      const reviews = attempts.filter(a=>images.has(a.requestId) && a.mapPngSha256 &&
        a.status === 200 && a.stop === 'end_turn' && a.text?.length <= 16384)
      if (reviews.length) await saveEvidence(root,'image-replies.json',
        reviews.map(({requestId,providerModel,mapPngSha256,text})=>({requestId,providerModel,mapPngSha256,text})))
      await saveEvidence(root,'attempts.json',attempts.map(({requestId,sessionId,turnIndex,bodySha256,status,stop,latencyMs})=>
        ({requestId,sessionId,turnIndex,bodySha256,status,stop,latencyMs})))
      for (const cursor of turns) cursor.native = await readLiveTurn(root,cursor)
      await saveEvidence(root,'session.json',sessionEvidence(turns,attempts,rows,usage))
    }
  } finally { db.close() }
}

const sqliteSuffixes = ['', '-journal', '-wal', '-shm']
const matrixPathError = ()=>Object.assign(new Error('Use a private batch path for GIS_E2E_MATRIX_DB outside the evidence roots'),
  {code:'E2E_MATRIX_PATH'})

function includesPath(root,path) {
  const child = relative(root,path)
  return child !== '..' && !child.startsWith('..'+sep) && !isAbsolute(child)
}

/**
 * @param env - Batch environment with separate absolute SQLite paths.
 * @param scenarioRoots - Evidence and workspace roots. A planned root needs an existing parent.
 * @returns The two validated paths, before any SQLite connection starts.
 */
export function guardMatrixDatabases(env,scenarioRoots) {
  const {GIS_RESOURCE_BROKER_DB:broker,GIS_E2E_MATRIX_DB:matrix} = env
  const roots = scenarioRoots.map(root=>{
    const path = resolve(root)
    return lstatSync(path,{throwIfNoEntry:false}) ? realpathSync(path) : join(realpathSync(dirname(path)),basename(path))
  })
  if (!broker) throw invalidBrokerPath()
  deploymentEnv({GIS_RESOURCE_BROKER_DB:broker})
  privatePrincipal(dirname(broker),'directory','E2E_BROKER_PATH')
  if (roots.some(root=>includesPath(root,broker))) throw invalidBrokerPath()

  try {
    if (!isAbsolute(matrix) || resolve(matrix) !== matrix || realpathSync(dirname(matrix)) !== dirname(matrix) ||
        roots.some(root=>includesPath(root,matrix))) throw matrixPathError()
    privatePrincipal(dirname(matrix),'directory','E2E_MATRIX_PATH')
    const brokerFiles = new Set(sqliteSuffixes.map(suffix=>broker+suffix))
    for (const suffix of sqliteSuffixes) {
      const file = matrix+suffix
      if (brokerFiles.has(file)) throw matrixPathError()
      if (lstatSync(file,{throwIfNoEntry:false})) privatePrincipal(file,'file','E2E_MATRIX_PATH')
    }
  } catch (error) {
    if (error.code === 'E2E_MATRIX_PATH') throw error
    throw matrixPathError()
  }
  return {GIS_RESOURCE_BROKER_DB:broker,GIS_E2E_MATRIX_DB:matrix}
}

const matrixEvidenceError = ()=>Object.assign(new Error('MATRIX_EVIDENCE'),{code:'MATRIX_EVIDENCE'})
const mountedPackId = /^gis-pack-[a-z0-9-]{1,80}$/u

/**
 * @param root - Private output directory for a new matrix-summary.json and its scan report.
 * @param options - Batch env, ordered journeys ({id, root}), and optional pack coverage and full batch scan root.
 * Supply a credential file and model for an isolated scan, or literal needles already held by the caller.
 * @returns The reconciled costs and observed launch metadata. Call after all launch processes have exited.
 * Rejects incomplete accounting before writing the summary, and rejects leaks before evidence can be archived.
 */
export async function saveMatrixSummary(root,{env,journeys,secrets,coverage,scanRoot,credential,model}) {
  const output = realpathSync(root)
  privatePrincipal(output,'directory','MATRIX_EVIDENCE')
  const scenarioRoots = journeys.map(journey=>realpathSync(journey.root))
  const ids = journeys.map(journey=>journey.id)
  if (!ids.length || ids.some(id=>typeof id !== 'string' || !identifier.test(id)) ||
      new Set(ids).size !== ids.length || new Set(scenarioRoots).size !== scenarioRoots.length) throw matrixEvidenceError()
  const {GIS_E2E_MATRIX_DB:matrix} = guardMatrixDatabases(env,[output,...scenarioRoots])
  let total = 0
  const entries = scenarioRoots.map((scenario,index)=>{
    const {journal,usage,rows} = JSON.parse(readPrivate(join(scenario,'ledger.json'),'MATRIX_EVIDENCE'))
    const cap = usage?.budgetCap
    checkUsage(usage,cap)
    if (journal !== 'wal' || !Number.isSafeInteger(cap) || cap < MATRIX_BUDGET.floor || cap > MATRIX_BUDGET.launch ||
        !Array.isArray(rows) || rows.length !== usage.requests ||
        rows.some(row=>row?.status !== 'settled' || !Number.isSafeInteger(row.estimatedCost) || row.estimatedCost < 0) ||
        rows.reduce((cost,row)=>cost+row.estimatedCost,0) !== usage.committed) throw matrixEvidenceError()
    const {cliProfile,mountedPacks} = JSON.parse(readPrivate(join(scenario,'launch.json'),'MATRIX_EVIDENCE'))
    if (cliProfile !== liveProfile || !Array.isArray(mountedPacks) || !mountedPacks.includes('gis-pack-foundation') ||
        mountedPacks.some(pack=>typeof pack !== 'string' || !mountedPackId.test(pack)) ||
        new Set(mountedPacks).size !== mountedPacks.length) throw matrixEvidenceError()
    total += usage.committed
    return {id:ids[index],cliProfile,mountedPacks,committed:usage.committed}
  })
  const budget = matrixBudget(matrix)
  if (total > MATRIX_BUDGET.total || total !== budget.committed) throw matrixEvidenceError()
  const summary = {budgetCap:MATRIX_BUDGET.total,...budget,journeys:entries,...(coverage && {coverage})}
  createPrivateFile(join(output,'matrix-summary.json'),JSON.stringify(summary,null,2)+'\n')
  const scanRoots = scanRoot ? [scanRoot] : scenarioRoots
  if (credential) await scanIsolated(output,credential,model,scanRoots)
  else await scan(output,secrets,scanRoots)
  return summary
}

const privateKeyName = /\.(?:key|pk8|pkcs8)(?:$|[.~])|(?:^|[._-])(?:private|key|ed25519|local[._-]authoring|release|signing|publisher)\.(?:pem|der)(?:$|[.~])/iu
const pemKey = 'PRIVATE KEY-----'
const privateKeyBytes = [pemKey, Buffer.from(pemKey,'utf16le'), 'openssh-key-v1\0',
  // RFC 8410 Ed25519 AlgorithmIdentifier followed by the nested private-key octet strings.
  Buffer.from('300506032b657004220420','hex'), 'MC4CAQAwBQYDK2VwBCIE']
const fullScanScope = 'credentials+private-keys'

/**
 * @param root - Report directory. With credential needles it receives scan.json, otherwise private-key-scan.json.
 * @param secrets - Credential paths, keys and tokens available to the caller.
 * @param additionalRoots - Final journey trees, including those stored separately from the summary.
 * @returns Completion of the scan. Counts are saved before rejecting a leak.
 */
export async function scan(root,secrets = [],additionalRoots = []) {
  const needles = [...secrets].filter(value=>value?.length)
  const scope = needles.length ? fullScanScope : 'private-keys-only'
  const containsSecret = createSecretScanner([...needles,...privateKeyBytes])
  const seen = new Set()
  let files = 0, hits = 0
  for (const directory of [root,...additionalRoots]) {
    for (const item of await readdir(realpathSync(directory),{recursive:true,withFileTypes:true})) {
      if (item.isDirectory()) continue
      if (!item.isFile()) throw new Error('SCAN_SOURCE')
      const file = join(item.parentPath,item.name)
      if (seen.has(file)) continue
      seen.add(file)
      files++
      if (privateKeyName.test(item.name) || await containsSecret(file)) hits++
    }
  }
  const report = join(root,needles.length ? 'scan.json' : 'private-key-scan.json')
  await rm(report,{force:true})
  createPrivateFile(report,JSON.stringify({scope,files,hits},null,2)+'\n')
  if (hits) throw Object.assign(new Error('LEAK'),{code:'LEAK'})
}

/**
 * @param root - Report directory for the post-write credential and private key scan.
 * @param credential - Canonical env file outside the evidence trees, passed only to the scan subprocess.
 * @param model - Model used by the live proxy to select the credential.
 * @param additionalRoots - Other evidence trees to scan.
 * @returns Completion of the local scan. The subprocess returns its exit status and writes counts only.
 */
export async function scanIsolated(root,credential,model,additionalRoots = []) {
  const child = spawn(process.execPath,[import.meta.filename,root,model,...additionalRoots],{
    env:{GIS_LAUNCHER_ENV_FILE:credential},stdio:'ignore',
  })
  const [code] = await once(child,'exit')
  if (code !== 0) throw new Error(code === 1 ? 'LEAK' : 'MATRIX_SCAN')
}

if (import.meta.main) {
  const [root,model,...additionalRoots] = process.argv.slice(2)
  const file = process.env.GIS_LAUNCHER_ENV_FILE
  try {
    if (!file || !isAbsolute(file) || realpathSync(file) !== file || !lstatSync(file).isFile() ||
        [root,...additionalRoots].some(directory=>includesPath(realpathSync(directory),file))) throw new Error('MATRIX_SCAN')
    const key = await requireCredential(credentials(true),model)
    await scan(root,[file,key],additionalRoots)
  } catch (error) {
    process.exitCode = error.code === 'LEAK' ? 1 : 2
  }
}
