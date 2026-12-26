/** Receipt and event tampering must fail even after a successful workflow. */
import test from 'node:test'
import '../../packages/gis/sandbox-runner/tests/isolated-broker.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { auditedProducer, emitReceiptV2, matchesReceiptV2 } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { reopenArtifact } from './readback-reopen.mjs'
import { clean, decodeReadback, tableSchema, verifyRow } from './verify.mjs'
import rows from './w4.json' with {type:'json'}

const hash = value => createHash('sha256').update(value).digest('hex')
const data = '{"linearM":0.25,"angularArcsec":450,"elevationM":0.125}'
const output = {path:'runs/closure.json',sha256:hash(data),sizeBytes:data.length,mediaType:'application/json'}
const fixtures = {
  ingest: [1,'gpkg','application/geopackage+sqlite3',{crsEpsg:4326,featureCount:2,duplicatesRemoved:1}],
  atlas: [2,'html','text/html',{sheets:2,periods:2,featureCount:3,offline:true}],
  mcda: [2,'tif','image/tiff',{validCells:9,criteria:2,minScore:0,meanScore:0.5,maxScore:1}],
  inundation: [1,'tif','image/tiff',{basinCells:9,floodedCells:4,pixelAreaM2:100,waterLevelM:4,maxDepthM:2,selectedBasinTruncated:true}],
  transition: [4,'tif','image/tiff',{lowLow:1,lowHigh:2,highLow:3,highHigh:4,validCells:10,pixelAreaM2:25,threshold:0}],
  residual: [1,'json','application/json',{observations:6,rSquared:0.9,rmse:1,moranI:-0.5,breuschPaganLM:2,hc3SE:[1,2]}],
  closure: [1,'json','application/json',{legs:4,...JSON.parse(data),linearToleranceM:0.25,angularToleranceArcsec:400,elevationToleranceM:0.1}],
}
function receipt(spec) {
  const {id,version,composite} = auditedProducer(spec.name)
  const [n,ext,mediaType,readback] = fixtures[composite]
  const inputs = spec.args.composite.inputs.map(path=>({path,sha256:hash(path),sizeBytes:10}))
  assert.equal(inputs.length,n)
  return {success:true,sessionId:'session',callId:'id',tool:spec.name,plugin:id,pluginVersion:version,composite,
    inputs,readback,output:{...output,path:'runs/closure.'+ext,mediaType},qc:{status:'PASSED',readbackPassed:true},
    execution:{state:'completed'}}
}

for (const spec of rows.flatMap(row=>row.tools).filter(t=>t.args.composite)) {
  test(spec.name+' verifies the reopened measurements and rejects altered facts, cards and bytes',()=>{
    const raw = receipt(spec)
    const value = emitReceiptV2(raw)
    assert(matchesReceiptV2(value))
    assert(value.verifiedFacts.every(f=>f.sourceField && f.unit && f.definition && /^[a-f0-9]{64}$/.test(f.readbackHash)))
    assert(!matchesReceiptV2({...value,output:{...value.output,sha256:hash('altered')}}))
    assert(!matchesReceiptV2({...value,deliveryCard:'fake'}))
    assert(!matchesReceiptV2({...value,verifiedFacts:[]}))
    assert.throws(()=>emitReceiptV2({...raw,readback:{}}))
    if (raw.composite === 'transition') {
      const v = Object.fromEntries(value.verifiedFacts.map(f=>[f.name,f.value]))
      assert.deepEqual([v.rowLowM2,v.rowHighM2,v.columnLowM2,v.columnHighM2,v.totalHa],[75,175,100,150,.025])
      assert.throws(()=>emitReceiptV2({...raw,readback:{...raw.readback,validCells:9}}))
    }
    if (raw.composite === 'closure') {
      assert.match(value.deliveryCard,/linearPass=true/)
      assert.match(value.deliveryCard,/angularPass=false/)
      assert.match(value.deliveryCard,/elevationPass=false/)
    }
  })
}

test('table rejects missing or duplicated requirements and invalid group or row sizes',()=>{
  assert.equal(tableSchema.parse(rows).length,4)
  for (const patch of [{tools:[]},{tools:rows[0].tools.slice(1)},{tools:[...rows[0].tools,...rows[1].tools]},
    {tools:Array(3).fill(rows[0].tools[0])},{group:'G9'},{tools:rows[0].tools.map(t=>({...t,facts:{}}))}]) {
    assert(!tableSchema.safeParse([{...rows[0],...patch}]).success)
  }
  assert(!clean('test canary', ['canary']))
  assert(!clean('Authorization: Bearer abcdefghijklmnop', []))
  assert(!clean('api_key=aaaaaaaaaaaa', []))
})

test('each trace needs unique calls, accounting, facts, digest and independent file evidence',async t=>{
  const root = await mkdtemp(join(tmpdir(),'gis-unit-'))
  t.after(()=>rm(root,{force:true,recursive:true}))
  const spec = tableSchema.parse(rows)[2].tools[2]
  spec.args.composite.output = 'closure.json'
  const raw = receipt(spec)
  raw.output.path = 'closure.json'
  const value = emitReceiptV2(raw)
  await writeFile(join(root,'closure.json'), data)
  const usage = {inputTokens:40,outputTokens:20,cacheReadTokens:3,cacheWriteTokens:0}
  const call = {name:spec.name,callId:'id',step:1,arguments:JSON.stringify(spec.args)}
  const events = [
    {type:'assistant/message',seq:1,data:{step:1,requestId:'req',usage,message:{content:[{type:'tool-call',...call,id:'id'}]}}},
    {type:'tool/call',seq:2,data:call},
    {type:'tool/result',seq:3,data:{step:1,message:{toolCallId:'id',isError:false,content:[{type:'text',text:JSON.stringify(value)}]}}},
  ]
  const requests = [{requestId:'req',usage,callIds:['id']}]
  async function verify(patch={}, tool=spec) {
    const out = await verifyRow({tools:[tool,...rows[0].tools.slice(1)]},{
      sessionId:'session',leakFree:true,root,events,requests,signal:AbortSignal.timeout(25000),...patch})
    assert(out.slice(1).every(r=>!r.passed))
    return out[0]
  }
  assert((await verify()).passed)
  for (const [patch,stage] of [[{events:[]},'CALL'],[{events:[...events,events[1]]},'CALL'],
    [{events:events.slice(0,2)},'RECEIPT'],[{requests:[]},'USAGE'],[{requests:requests.concat(requests)},'USAGE'],
    [{requests:[{...requests[0],usage:{...usage,outputTokens:0}}]},'USAGE'],[{leakFree:false},'SECRET']]) {
    assert.equal((await verify(patch)).failure,stage)
  }
  assert.equal((await verify({}, {...spec,receipt:'v1'})).failure,'RECEIPT')
  assert.equal((await verify({}, {...spec,facts:{linearPass:false}})).failure,'FACTS')
  assert.equal((await verify({}, {...spec,read:{linearM:100}})).failure,'ARTIFACT')
  await writeFile(join(root,'closure.json'),data.replace('0.25','0.26'))
  assert.equal((await verify()).failure,'ARTIFACT')
})

test('a declared v1 style requires both native QC and an independently reopened file',async t=>{
  const root = await mkdtemp(join(tmpdir(),'gis-v1-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const name = 'map.create_style'
  const args = {output:'style.json'}
  const spec = {name,args,receipt:'v1',facts:{readbackPassed:true},read:{schemaVersion:1}}
  const bytes = '{"schemaVersion":1}'
  await writeFile(join(root,args.output),bytes)
  const value = {tool:name,success:true,sessionId:'session',callId:'c',pluginVersion:'1.0.0',qc:spec.facts,
    output:{path:args.output,sha256:hash(bytes),sizeBytes:bytes.length}}
  const usage = {inputTokens:5,outputTokens:3,cacheReadTokens:1,cacheWriteTokens:0}
  const call = {step:1,name,arguments:JSON.stringify(args),callId:'c'}
  const events = [
    {type:'assistant/message',seq:1,data:{step:1,requestId:'req',usage,message:{content:[{...call,type:'tool-call',id:'c'}]}}},
    {type:'tool/call',seq:2,data:call},
    {type:'tool/result',seq:3,data:{step:1,message:{toolCallId:'c',isError:false,content:[{type:'text',text:JSON.stringify(value)}]}}},
  ]
  const input = {root,sessionId:'session',events,requests:[{requestId:'req',usage,callIds:['c']}],leakFree:true,signal:AbortSignal.timeout(20000)}
  const [record] = await verifyRow({tools:[spec]},input)
  assert(record.passed)
  assert.equal((await verifyRow({tools:[{...spec,receipt:'v2'}]},input))[0].failure,'RECEIPT')
})

test('reopens an offline map independently and rejects changed bytes or unreadable content', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gis-readback-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = 'atlas.html'
  const html = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'">
<section><svg viewBox="0 0 1 1"><g></g></svg></section><script>map.onclick = () => {}</script>`
  const output = {path, sha256:hash(html), sizeBytes:Buffer.byteLength(html)}
  const signal = () => AbortSignal.timeout(25000)
  await writeFile(join(root, path), html)
  assert.deepEqual(await reopenArtifact(root, output, signal()), {sheets:1, maps:1, symbols:1})

  const invalid = html.replace('.onclick', '.onkeyup')
  assert.equal(Buffer.byteLength(invalid), output.sizeBytes)
  await writeFile(join(root, path), invalid)
  await assert.rejects(reopenArtifact(root, output, signal()), {code:'APPROVAL_DIGEST_MISMATCH'})
  await assert.rejects(reopenArtifact(root, {...output, sha256:hash(invalid)}, signal()), {code:'PROCESS_FAILED'})
})

test('readback rejects oversized UTF-8 replies before JSON parsing', () => {
  const limit = 2 ** 20
  const empty = '{"text":""}\n'
  const text = '城'.repeat(Math.floor((limit - Buffer.byteLength(empty)) / 3))
  const pad = 'a'.repeat(limit - Buffer.byteLength(empty + text))
  const stdout = JSON.stringify({text:text + pad}) + '\n'
  assert.equal(Buffer.byteLength(stdout), limit)
  assert.deepEqual(decodeReadback(stdout), {text:text + pad})
  assert.throws(() => decodeReadback(stdout + ' '), /READBACK_LIMIT/)
  assert.throws(() => decodeReadback('[]'), /READBACK_FORMAT/)
})
