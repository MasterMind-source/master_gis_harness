/** Each required tool must independently pass event, native receipt, file and request checks. */
import { readAnalytical } from './analytics.mjs'
import { isDeepStrictEqual } from 'node:util'
import { readFile, realpath, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join, extname, relative, isAbsolute } from 'node:path'
import { z } from 'zod'
import { SandboxError, withSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { producerReceipt, producerReceiptV1 } from '@deepseek-ai/dsh-gis-workbench-policy'
import { gisCapability, matchesReceiptV2, nativeFacts, nativeReceiptReadbackFile } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'

const fields = z.record(z.string().min(1), z.json()).refine(obj => Object.keys(obj).length > 0)
const entry = z.strictObject({
  name: z.string().min(1), args: z.record(z.string(), z.json()), facts: fields, read: fields,
  preview: z.boolean().optional(), receipt: z.enum(['v1','v2']).default('v2'),
})
const unique = list => new Set(list).size === list.length
export const tableSchema = z.array(z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_-]+$/), group: z.string().regex(/^G[1-8]$/), prompt: z.string().min(1),
  isolated: z.literal(true).optional(),
  tools: z.array(entry).min(1).max(5).refine(tools => unique(tools.map(tool => tool.name))),
}).refine(row=>row.isolated ? ['G2','G3','G4','G5','G6','G7'].includes(row.group) && row.tools.length===1 && row.tools[0].receipt==='v2' : !['G4','G5','G6'].includes(row.group) && row.tools.length>=3 && !row.tools.some(tool=>/^(photo|ext\.(colmap|opendronemap))\./.test(tool.name)))).min(1).refine(rows => unique(rows.map(row => row.id)))
export const usageSchema = z.strictObject({
  inputTokens: z.int().nonnegative(), outputTokens: z.int().positive(),
  cacheReadTokens: z.int().nonnegative(), cacheWriteTokens: z.int().nonnegative(),
})
export function clean(text, secrets) {
  return !secrets.some(value => value && text.includes(value))
    && !/(?:\bsk-[\w-]{12,}|bearer\s+[\w.~-]{12,}|(?:api[_-]?key|session_token)["' ]*[:=]["' ]*[\w.-]{10,})/i.test(text)
}

function check(condition, code) {
  if (!condition) throw new Error(code)
}
function expectFields(actual, expected, code) {
  for (const [key, value] of Object.entries(expected)) {
    check(Object.hasOwn(actual,key) && isDeepStrictEqual(actual[key], value), code)
  }
}
export function substitute(data, variables) {
  return JSON.parse(JSON.stringify(data), (_, value) => {
    if (typeof value !== 'string' || !value.startsWith('$')) return value
    check(Object.hasOwn(variables, value.slice(1)), 'REFERENCE')
    return variables[value.slice(1)]
  })
}

const readbackBytes = 2 ** 20
const shapeSidecars = new Set(['.dbf', '.shx', '.prj', '.cpg', '.qpj', '.qix', '.sbn', '.sbx',
  '.aih', '.ain', '.atx', '.ixs', '.mxs', '.fbn', '.fbx', '.shp.xml', '.fix'])

/** Decode a complete, bounded JSON reply.
 * @param {string} stdout - Worker output, including its final newline.
 * @returns {object} Independent artifact measurements.
 */
export function decodeReadback(stdout) {
  check(Buffer.byteLength(stdout, 'utf8') <= readbackBytes, 'READBACK_LIMIT')
  const data = JSON.parse(stdout)
  check(data && typeof data === 'object' && !Array.isArray(data), 'READBACK_FORMAT')
  return data
}

async function reopen(root, output, signal, siblings = []) {
  const {path, sha256, sizeBytes} = output
  check(/^[a-f0-9]{64}$/.test(sha256) && Number.isSafeInteger(sizeBytes) && sizeBytes > 0, 'ARTIFACT')
  const suffix = path.toLowerCase().endsWith('.geo.pdf') ? '.geo.pdf' : extname(path).toLowerCase()
  const name = 'artifact' + suffix
  const stem = path.slice(0, -suffix.length)
  const shape = suffix === '.shp'
  const sidecars = shape ? siblings.filter(item => item.path.startsWith(stem + '.')
    && (shapeSidecars.has(item.path.slice(stem.length).toLowerCase())
      || /^\.[^.]+\.atx$/i.test(item.path.slice(stem.length)))) : []
  const expected = new Map([[name, output]])
  for (const item of sidecars) {
    const alias = 'artifact' + item.path.slice(stem.length).toLowerCase()
    check(!expected.has(alias) && /^[a-f0-9]{64}$/.test(item.sha256)
      && Number.isSafeInteger(item.sizeBytes) && item.sizeBytes > 0, 'ARTIFACT')
    expected.set(alias, item)
  }
  const inputBytes = [...expected.values()].reduce((total, file) => total + file.sizeBytes, 0)
  return withSandbox({root, worker: join(import.meta.dirname, 'readback.py'),
    ...(['.nc', '.nc4', '.cdf'].includes(suffix) ? {deployment:{kind:'deps',venv:'time-cube',root:'/opt/venvs/time-cube'}} : {}),
    inputs: [{path, name, ...(!shape && {sha256}), maxBytes:shape ? inputBytes : sizeBytes, exactBytes:true}], inputBytes,
    outputBytes:readbackBytes, stdoutBytes:readbackBytes}, signal, async job => {
    check(Object.keys(job.inputs).length === expected.size, 'HASH')
    for (const [alias, file] of expected) {
      check(job.inputs[alias]?.bytes === file.sizeBytes && job.inputs[alias].sourceSha256 === file.sha256, 'HASH')
    }
    return decodeReadback((await job.run({name})).stdout)
  })
}

/** Read persisted events. An omitted call still gets its own failed record. */
export async function verifyRow(row, {ctx, root, state, sessionId, events, requests, leakFree, variables, signal}) {
  const records = []
  const calls = events.filter(e => e.type === 'tool/call')
  const seen = {...variables}
  for (const [index, spec] of row.tools.entries()) {
    const record = {name:spec.name, plugin:gisCapability(spec.name)?.id, invoked:false, leakFree, passed:false}
    records.push(record)
    let stage = 'SECRET'
    try {
      check(leakFree, stage)
      stage = 'CALL'
      const matches = calls.filter(e => e.data.name === spec.name)
      check(matches.length === 1, stage)
      const {data, seq} = matches[0]
      const {callId, step} = data
      const args = JSON.parse(data.arguments)
      const results = events.filter(e => e.type === 'tool/result' && e.data.message.toolCallId === callId)
      const status = results.length === 1 && results[0].data.message.isError === false ? 'success' : 'failed'
      Object.assign(record,{invoked:true, args, callId, status})
      if (status === 'failed') record.errorCode = results[0]?.data.message.content[0]?.text?.match(/GIS_[A-Z_]+/)?.[0] ?? 'TOOL_FAILED'
      check(isDeepStrictEqual(args, substitute(spec.args, seen)), 'ARGUMENTS')
      seen['call'+index] = callId
      stage = 'USAGE'
      const attempts = events.filter(e => e.type === 'assistant/message' && e.data.step === step && e.seq < seq)
      check(attempts.length === 1, stage)
      const {message,requestId,usage} = attempts[0].data
      const account = requests.filter(r => r.requestId === requestId)
      check(account.length === 1 && requestId && isDeepStrictEqual(account[0].usage, usage)
        && account[0].callIds.includes(callId) && message.content.some(c => c.type === 'tool-call'
          && c.id === callId && c.name === spec.name && c.arguments === data.arguments), stage)
      Object.assign(record,{requestId, usage:usageSchema.parse(usage)})
      stage = 'RECEIPT'
      check(status === 'success' && results[0].data.step === step, stage)
      const reader = spec.receipt === 'v1' ? producerReceiptV1 : producerReceipt
      const parts = results[0].data.message.content
      check(parts.length === 1 && parts[0].type === 'text', stage)
      const raw = JSON.parse(parts[0].text)
      const identity = {tool:spec.name,plugin:record.plugin,sessionId,callId}
      if (raw.workbench) check(isDeepStrictEqual(raw.workbench,identity) && matchesReceiptV2(raw),stage)
      const companion = nativeReceiptReadbackFile(raw, identity)
      let readback
      if (companion) {
        const path = join(root,companion.path)
        check(await realpath(path) === path && (await stat(path)).size <= companion.maxBytes,stage)
        readback = await readFile(path,{signal})
      }
      const receipt = raw.workbench && (!gisCapability(spec.name).receiptVersion || (row.isolated && ['spatial.regression.fit','survey.adjust_network','raster.change_detect'].includes(spec.name) && !args.composite))
        ? raw : reader(events, callId, sessionId, code => { throw new Error(code) }, readback)
      const card = receipt.receiptVersion === undefined && receipt.evidence?.receiptVersion === 'gis.receipt.v2'
        ? receipt.evidence : receipt
      record.receiptVersion = card.receiptVersion
      if (spec.name === 'workspace.reference') seen.ref = raw.ref
      if (spec.receipt === 'v2') check(card.receiptVersion === 'gis.receipt.v2', stage)
      record.receipt = spec.receipt
      if (spec.receipt === 'v2') {
        record.verifiedFacts = card.verifiedFacts
        record.deliveryCard = card.deliveryCard
      }
      stage = 'FACTS'
      record.facts = spec.receipt === 'v2' ? Object.fromEntries(card.verifiedFacts.map(f => [f.name,f.value])) : receipt.qc
      const mixed = args.mode === 'bundle-mixed-v1'
      const sources = mixed ? [args.callId, args.mapCallId].map(id => records.find(r => r.passed && r.callId === id).output) : []
      if (mixed) check(isDeepStrictEqual(sources.map(s=>s.sha256), receipt.inputs.map(s=>s.sha256)), stage)
      // Sample tables also pin measurements outside the producer's published card.
      let measurements = record.facts
      if (row.isolated && !raw.workbench && ['G3','G5','G7'].includes(row.group)) {
        const {receiptVersion, verifiedFacts, deliveryCard, ...summary} = raw
        const facts = nativeFacts(summary,identity,true)
        check(facts,stage)
        measurements = Object.fromEntries(facts.map(f=>[f.name,f.value]))
      }
      expectFields(measurements, mixed ? substitute(spec.facts, {sourceBytes:sources.reduce((n,s)=>n+s.sizeBytes,0)}) : spec.facts, stage)
      stage = 'ARTIFACT'
      if (row.isolated && !args.composite) {
        record.sessionId = sessionId
        Object.assign(record,await readAnalytical(root,record,raw,parts[0].text,
          output=>reopen(root,output,signal,Object.values(receipt.artifacts ?? receipt.outputs ?? {})),row.group))
        if (['G3','G4','G5','G6','G7'].includes(row.group)) {
          check(isDeepStrictEqual(measurements,spec.facts),'FACTS')
        }
        for (const [key,value] of Object.entries(spec.read)) {
          check(isDeepStrictEqual(key.split('.').reduce((obj,k)=>obj?.[k],record.readback),value),stage)
        }
        record.passed = true
        continue
      }
      let output = receipt.output
      if (spec.name.startsWith('project.')) {
        const bytes = await readFile(state)
        const project = JSON.parse(bytes).tables.workspaces[raw.workspaceId]
        if (args.root === 'newSite') {
          check(project.path === join(root,'survey') && raw.workspaceId !== variables.project && raw.access === 'unauthorized',stage)
        } else check(project.path === root && raw.workspaceId === variables.project,stage)
        if (spec.name === 'project.session') check(project.sessionIds.includes(sessionId) && raw.sessionId === sessionId,stage)
        record.output = {path:state,sizeBytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}
        record.readback = project
        expectFields(project,spec.read,stage)
        record.passed = true
        continue
      }
      if (spec.name.startsWith('workspace.')) {
        const path = raw.readme ?? raw.ref.path
        check(path === (raw.readme ? args.path+'/README.md' : args.path ?? args.ref.path),stage)
        if (spec.name === 'workspace.resolve') check(raw.freshness==='current' && isDeepStrictEqual(raw.ref,args.ref),stage)
        check(!isAbsolute(path) && !path.split('/').includes('..') && await realpath(join(root,path)) === join(root,path),stage)
        const bytes = await readFile(join(root,path))
        output = {path,sha256:createHash('sha256').update(bytes).digest('hex'),sizeBytes:bytes.length}
      }
      if (receipt.workbench) {
        const primary = receipt.files?.find(item=>item.path===output?.image) ?? receipt.outputs?.relativeDepth ?? output
        const path = isAbsolute(primary.path) ? relative(root,primary.path) : primary.path
        check(!path.split('/').includes('..') && !isAbsolute(path),stage)
        const sizeBytes = primary.sizeBytes ?? primary.size ?? primary.bytes ?? (await stat(join(root,path))).size
        output = {path,sha256:primary.sha256,sizeBytes}
      }
      record.output = output
      if (args.composite) {
        check(receipt.output.path === args.composite.output &&
          isDeepStrictEqual(receipt.inputs.map(item=>item.path),args.composite.inputs),stage)
      }
      const members = receipt.artifacts ?? receipt.outputs
      const siblings = Object.values(members ?? {})
      record.readback = await reopen(root, output, signal, siblings)
      expectFields(record.readback, spec.read, stage)
      if (members) {
        record.members = []
        for (const member of Object.values(members).filter(m=>m.path !== output.path)) {
          record.members.push({output:member,readback:await reopen(root,member,signal,siblings)})
        }
      }
      if (receipt.composite === 'archive') check(record.readback.digest === receipt.inputs[0].sha256, stage)
      if (mixed) check(isDeepStrictEqual(record.readback.digests.slice(0,2), sources.map(s=>s.sha256)), stage)
      if (spec.preview) {
        stage = 'PREVIEW'
        const view = await ctx.gisDataPreview.preview({sessionId, workspaceRoot:root},receipt.output.path,signal)
        check(view.ok && view.value.sha256 === receipt.output.sha256 && view.value.source.verified
          && view.value.source.callId === callId,stage)
        record.preview = {format:view.value.format, sha256:view.value.sha256}
      }
      record.passed = true
    } catch (error) {
      record.failure = stage
      if (error instanceof SandboxError && error.code.startsWith('READBACK_')) record.readbackError = error.code
    }
  }
  return records
}
