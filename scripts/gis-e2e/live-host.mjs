/** Exclusive launcher process for an authorized Linux table. Only this process resolves the provider key. */
import { createReadStream } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Ledger } from '../../packages/gis/launcher-core/lib/types/ledger.js'
import { listen } from '../../packages/gis/launcher-core/lib/types/proxy.js'
import { MESSAGES_TOOL_CHANGES_BETA } from '../../packages/llm/llm-deepseek/lib/types/messages-api.js'
import { launcher } from '../../packages/gis/launcher-core/lib/index.js'
import { credentials } from '../../packages/gis/launcher-core/lib/types/credentials.js'

const [root, directory, mode, model] = process.argv.slice(2)
const id = 'table'
const save = (name, data) => writeFile(join(root, name), JSON.stringify(data,null,2)+'\n',{mode:0o600})
const abort = new AbortController()
const attempts = []
let app, ready, closing
// The activation benchmark boots its own built profile and needs the Messages tool-change header.
async function activationProxy(rates) {
  const ledger = new Ledger(join(root,'host'))
  let proxy
  try {
    proxy = await listen(ledger,{rates,concurrency:1,credential:credentials(true)})
  } catch (error) {
    ledger.close()
    throw error
  }
  const session = proxy.issue(id)
  app = {
    messages(_id,requestId,body,signal) {
      const headers = {authorization:'Bearer '+session.token,'x-deepseek-harness-request-id':requestId}
      if (JSON.parse(body).messages.some(m=>Array.isArray(m.content) &&
        m.content.some(block=>['tool_addition','tool_removal'].includes(block.type)))) {
        headers['anthropic-beta']=MESSAGES_TOOL_CHANGES_BETA
      }
      return fetch(proxy.url+'/v1/messages',{method:'POST',redirect:'error',headers,body,signal})
    },
    async dispatch({action}) {
      if (action==='usage') return ledger.summary()
      if (action==='stop') return session.revoke()
      throw new Error('ACTION')
    },
    async close() { try { await proxy.close() } finally { ledger.close() } },
  }
  ready = session
  return {model,port:Number(new URL(proxy.url).port)}
}

async function start() {
  if (!process.send || process.platform !== 'linux' || !['native','oci','activation'].includes(mode)) throw new Error('HOST')
  const rates = {[model]:{context:1048576,input:1,output:2}}
  if (mode==='activation') return activationProxy(rates)
  await save('policy.json', {directory, publicKey:join(directory,'sha256.json.test.pub'),
    checkout:resolve(import.meta.dirname,'../..'), concurrency:1,
    rates})
  app = await launcher(root,true)
  if (!await credentials(true)(model)) throw new Error('CREDENTIAL')
  await app.dispatch({action:'create', id, mode, engine:'docker', packs:['gis-pack-workbench-all']})
  ready = await app.dispatch({action:'start',id})
  const auth = await fetch(ready.url+'/?token='+encodeURIComponent(ready.token),{redirect:'manual',signal:AbortSignal.timeout(10000)})
  await auth.body?.cancel()
  if (auth.status !== 303 || !auth.headers.has('set-cookie')) throw new Error('AUTH')
  return {model,port:Number(new URL(ready.url).port),auth:auth.status,cookie:true}
}

async function request(body) {
  const requestId = randomUUID()
  const entry = {requestId,model}
  attempts.push(entry)
  const start = performance.now()
  try {
    const reply = await app.messages(id,requestId,JSON.stringify({...body,model,stream:false}),abort.signal)
    entry.status = reply.status
    const data = await reply.json()
    if (!reply.ok) throw new Error('MODEL')
    entry.messageId = data.id
    entry.providerModel = data.model
    entry.usage = Object.fromEntries(Object.entries(data.usage).filter(([key,value]) =>
      key.endsWith('_tokens') && Number.isSafeInteger(value)))
    return {...data,requestId}
  } finally {
    entry.latencyMs = Math.round(performance.now()-start)
    await save('attempts.json',attempts)
  }
}

async function close() {
  abort.abort()
  if (!app) return
  let usage
  try {
    usage = await app.dispatch({action:'usage'})
    if (ready) await app.dispatch({action:'stop',id})
  } finally { await app.close() }
  const db = new DatabaseSync(join(root,'host/usage.sqlite'))
  try {
    const rows = db.prepare('SELECT requestId,instanceId,model,status,promptTokens,completionTokens,totalTokens FROM requests ORDER BY rowid').all()
    await save('ledger.json',{journal:db.prepare('PRAGMA journal_mode').get().journal_mode,usage,rows})
  } finally { db.close() }
  if (!ready) return
  const key = await credentials(true)(model)
  if (!key) throw new Error('SCAN')
  let files = 0, hits = 0
  for (const item of await readdir(root,{recursive:true,withFileTypes:true})) {
    if (item.isDirectory()) continue
    if (!item.isFile()) throw new Error('SCAN_SOURCE')
    files++
    const overlap = Math.max(Buffer.byteLength(key),Buffer.byteLength(ready.token)) - 1
    let tail = Buffer.alloc(0)
    for await (const chunk of createReadStream(join(item.parentPath,item.name))) {
      const bytes = Buffer.concat([tail,chunk])
      if (bytes.includes(key) || bytes.includes(ready.token)) {
        hits++
        break
      }
      tail = bytes.subarray(Math.max(0,bytes.length-overlap))
    }
  }
  await save('scan.json',{files,hits})
  if (hits) throw new Error('LEAK')
}

function shutdown() {
  closing ??= close().catch(()=>{ process.exitCode = 1 }).finally(()=>{
    if (process.connected) process.disconnect()
  })
  return closing
}

let task = start()
process.on('disconnect',()=>{ abort.abort(); void task.finally(shutdown) })
process.on('message', input=>{
  task = task.then(async()=>{
    if (input.close) return shutdown()
    const data = await request(input.body)
    process.send({data})
  }).catch(()=>{ if (process.connected) process.send({error:'PROXY'}) })
})
task = task.then(data=>process.send({data})).catch(async error=>{
  await save('startup.json',{stage:error.code === 'CREDENTIAL_UNAVAILABLE' || error.message === 'CREDENTIAL' ? 'credential' : ready ? 'auth' : 'launcher'})
  process.exitCode = 1
  if (process.connected) process.send({error:'LAUNCH'})
  return shutdown()
})
