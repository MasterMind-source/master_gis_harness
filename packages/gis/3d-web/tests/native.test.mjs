/** Test packed offline viewer preparation in the Assembly Loader and native tool executor. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readlinkSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg='@deepseek-ai/dsh-gis-3d-web'
const tool='three_d.web.prepare_viewer'
const pluginName='gis-3d-web'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=file=>JSON.parse(readFileSync(file,'utf8'))
const write=(file,value)=>writeFileSync(file,JSON.stringify(value,null,2)+'\n')
const {inputs}=read('fixture.json')
const cwd=process.cwd()
const workspace=resolve('workspace')
const runs=join(workspace,'runs')
const report={status:'FAIL',loaded:import.meta.resolve(pkg),refusals:[],checks:{}}

function proc(pid,file,reader=readFileSync) {
  try { return reader('/proc/'+pid+'/'+file,'utf8') }
  catch(error) {
    if(['ENOENT','ESRCH','EACCES','EPERM'].includes(error.code)) return ''
    throw error
  }
}
function descendants(pid) {
  return proc(pid,'task/'+pid+'/children').trim().split(/\s+/u).filter(Boolean)
    .flatMap(child=>[child,...descendants(child)])
}

test('packed web viewer enforces source identity, portable bytes, permissions and cancellation',async t=>{
  const hashes=()=>Object.fromEntries(inputs.map(file=>[file.path,sha(readFileSync(join(workspace,file.path)))]))
  const changed=join(workspace,'assets/changed.glb')
  unlinkSync(changed)
  writeFileSync(changed,'mutated')
  const before=hashes()
  assert.deepEqual(Object.keys(networkInterfaces()),['lo'])
  const core=[
    {id:'session',name:'@deepseek-ai/dsh-session'},
    {id:'projection',name:'@deepseek-ai/dsh-session-projection'},
    {id:'system-prompt',name:'@deepseek-ai/dsh-system-prompt'},
    {id:'tools',name:'@deepseek-ai/dsh-tools'},
    {id:'executor',name:'@deepseek-ai/dsh-tool-executor-native'},
    {id:'subprocess',name:'@deepseek-ai/dsh-subprocess-local'},
    {id:'sandbox-policy',name:'@deepseek-ai/dsh-sandbox-policy',config:{mode:'workspace-write',workspaceRoot:workspace}},
  ]
  const config={workspaceRoot:workspace,inputs}
  const plugin={id:pluginName,name:pkg,required:true,config}
  const profile=resolve('cordis.test.yml')
  write(profile,[...core,plugin])
  let ctx
  t.after(async()=>{
    await ctx?.fiber.dispose()
    write(process.env.GIS_LOCAL_WEB_REPORT,report)
  })
  ctx=await boot(pluginName+'-native',profile,undefined,undefined,pathToFileURL(cwd+'/').href)
  const gis=Array.from(ctx.loader.entries()).filter(entry=>entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry=>entry.options.name),[pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry=>entry.name),[tool])
  report.checks.registration=tool
  const agent=(id,path)=>{
    const session=ctx.sessions.create(id,{meta:{cwd:path}})
    return {id:session.id,session,ctx}
  }
  const current=agent('mesh-native',workspace)
  const readOnly=agent('mesh-readonly',workspace)
  readOnly.session.append('sandbox/mode',{mode:'read-only'})
  const request=(file='sample',output='unexpected')=>{
    const model_ref='assets/'+file+'.glb'
    return {schema_version:'1',model_ref,model_sha256:inputs.find(item=>item.path===model_ref)?.sha256 ??
      inputs[0].sha256,output_dir:'runs/'+output}
  }
  let seq=0
  const call=async(args,who=current,signal=new AbortController().signal)=>{
    const id='mesh-'+ ++seq
    const {results}=await ctx.tools.execute({agent:who,signal,calls:[{type:'tool-call',id,name:tool,arguments:JSON.stringify(args)}]})
    assert.equal(results.length,1)
    return {result:results[0].result,id}
  }
  const refuse=async(label,code,args,who,signal)=>{
    const {result}=await call(args,who,signal)
    assert.equal(result.isError,true,JSON.stringify(result))
    assert.match(JSON.stringify(result.content),new RegExp(code,'i'))
    assert.equal(result.value,undefined)
    report.refusals.push({label,code})
  }
  await refuse('unapproved source','PATH_DENIED',request('unapproved'))
  await refuse('separate workspace','PATH_DENIED',request(),agent('outside',cwd))
  await refuse('readonly Session','PATH_DENIED',request(),readOnly)
  await refuse('missing runs','PATH_DENIED',request())
  const outside=join(cwd,'outside-runs')
  mkdirSync(outside)
  symlinkSync(outside,runs)
  await refuse('linked result directory','PATH_DENIED',request())
  assert.deepEqual(readdirSync(outside),[])
  unlinkSync(runs)
  mkdirSync(runs)
  const original=join(workspace,request().model_ref)
  const held=join(workspace,'assets/held.glb')
  renameSync(original,held)
  symlinkSync(held,original)
  try { await refuse('linked source','PATH_DENIED',request()) }
  finally { unlinkSync(original); renameSync(held,original) }
  await refuse('input traversal','INVALID_REQUEST',{...request(),model_ref:'assets/../sample.glb'})
  await refuse('output traversal','INVALID_REQUEST',request('sample','../../outside'))
  await refuse('absolute source','INVALID_REQUEST',{...request(),model_ref:original})
  await refuse('revision mismatch','REVISION_MISMATCH',{...request(),model_sha256:'0'.repeat(64)})
  await refuse('unknown request version','INVALID_REQUEST',{...request(),schema_version:'2'})
  for(const [label,code] of Object.entries({
    changed:'INPUT_CHANGED','no-copy':'COPY_NOT_APPROVED',truncated:'INVALID_GLB','remote-uri':'EXTERNAL_RESOURCE',
    texture:'UNSUPPORTED_GLB',extension:'UNSUPPORTED_GLB','unsupported-transform':'UNSUPPORTED_GLB',
    'bad-accessor':'INVALID_GLB',cycle:'INVALID_GLB',oversized:'BUDGET_EXCEEDED',
  })) await refuse(label,code,request(label))
  assert.deepEqual(readdirSync(runs),[])

  const stop=new AbortController()
  const spawn=ctx.subprocess.spawn.bind(ctx.subprocess)
  let exit,watch,worker
  ctx.subprocess.spawn=spec=>{
    const handle=spawn(spec)
    if(spec.argv[0]==='/usr/bin/bwrap') {
      exit=handle.waitForExit()
      watch=(async()=>{
        const limit=Date.now()+4000
        while(Date.now()<limit) {
          for(const pid of descendants(process.pid)) {
            const exe=basename(proc(pid,'exe',readlinkSync))
            const state=proc(pid,'status').match(/^State:\s+(\S)/mu)?.[1]
            if(exe==='python3.14' && state && state!=='Z') {
              worker={pid:Number(pid),exe,state}
              stop.abort()
              return
            }
          }
          await delay(1)
        }
      })()
    }
    return handle
  }
  try {
    await refuse('running GLB worker cancellation','CANCELLED|aborted',request('large','cancelled'),current,stop.signal)
    await watch
    assert(worker && stop.signal.aborted && exit && await exit)
    assert.equal(proc(worker.pid,'status'),'')
    report.checks.cancelledWorkerExited=true
    report.checks.activeWorker=worker
  } finally { ctx.subprocess.spawn=spawn }
  assert.deepEqual(readdirSync(runs),[])
  const assertClean=()=>assert(!readdirSync(tmpdir()).some(entry=>entry.startsWith(pluginName+'-')))
  assertClean()
  const callArgs=request('sample','viewed')
  const {result,id}=await call(callArgs)
  assert.equal(result.isError,false,JSON.stringify(result))
  const summary=result.value
  const html=readFileSync(join(workspace,summary.viewer_ref),'utf8')
  const receipt=read(join(workspace,summary.receipt_ref))
  const embedded=html.match(/<script id="viewer-data" type="application\/json">(.*?)<\/script>/su)?.[1]
  assert(embedded)
  const data=JSON.parse(embedded)
  assert.equal(sha(Buffer.from(data.modelBase64,'base64')),before[callArgs.model_ref])
  assert.equal(receipt.viewer.embeddedDataSha256,sha(Buffer.from(embedded)))
  assert(html.includes("connect-src 'none'"))
  assert.deepEqual(summary.counts,{primitives:1,vertices:24,triangles:12})
  assert.deepEqual(summary.frame,{id:'LOCAL:WebViewerControl',kind:'LOCAL_UNREFERENCED',unit:'m',upAxis:'Z',
    originM:[850000000,-620000000,1250000]})
  assert.deepEqual(summary.qc,{inputIntegrity:'PASS',staticGlbProfile:'PASS',endpoint:'OFFLINE_FILE',
    modelAccuracy:'NOT_EVALUATED',browserExecution:'REQUIRES_BROWSER'})
  assert.equal(data.objectId,'ControlBox')
  assert.equal(receipt.sessionId,current.session.id)
  assert.equal(receipt.callId,id)
  assert.equal(receipt.input.sha256,callArgs.model_sha256)
  assert.equal(receipt.viewer.renderer,'three@0.180.0')
  for(const [file,info] of Object.entries(receipt.outputs)) {
    const data=readFileSync(join(workspace,summary.receipt_ref,'..',file))
    assert.deepEqual(info,{bytes:data.length,sha256:sha(data)})
  }
  const previous=readFileSync(join(workspace,summary.receipt_ref))
  await refuse('protect previous result','OUTPUT_CONFLICT',callArgs)
  assert(readFileSync(join(workspace,summary.receipt_ref)).equals(previous))
  assert.deepEqual(hashes(),before)
  assert.deepEqual(readdirSync(runs),['viewed'])
  report.checks.summary=summary
  assertClean()
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(),[])
  report.checks.disposed=true
  report.status='PASS'
})
