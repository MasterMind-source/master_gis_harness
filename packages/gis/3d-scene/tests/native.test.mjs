/** Test packed local scene composition in the Assembly Loader and native tool executor. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readlinkSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg='@deepseek-ai/dsh-gis-3d-scene'
const tool='three_d.scene.compose'
const pluginName='gis-3d-scene'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=file=>JSON.parse(readFileSync(file,'utf8'))
const write=(file,value)=>writeFileSync(file,JSON.stringify(value,null,2)+'\n')
const {inputs,requests}=read('fixture.json')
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

test('packed scene composition checks portable resources, camera, permissions and cancellation',async t=>{
  const hashes=()=>Object.fromEntries(inputs.map(file=>[file.path,sha(readFileSync(join(workspace,file.path)))]))
  const changed=join(workspace,'assets/changed/scene.json')
  unlinkSync(changed)
  writeFileSync(changed,'mutated')
  const changedAsset=join(workspace,'assets/changed-asset/models/box.glb')
  unlinkSync(changedAsset)
  writeFileSync(changedAsset,'mutated')
  const before=hashes()
  const goodAssetHashes=()=>Object.fromEntries(inputs[0].resources.map(file=>[file.uri,
    sha(readFileSync(join(workspace,'assets/sample',file.uri)))]))
  const assetsBefore=goodAssetHashes()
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
    write(process.env.GIS_LOCAL_SCENE_REPORT,report)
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
  const request=(file='sample',output='unexpected')=>({...requests[file],output_dir:'runs/'+output})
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
  await refuse('unapproved source','PATH_DENIED',request('unknown'))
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
  const original=join(workspace,request().scene_ref)
  const held=join(workspace,'assets/sample/held.json')
  renameSync(original,held)
  symlinkSync(held,original)
  try { await refuse('linked source','PATH_DENIED',request()) }
  finally { unlinkSync(original); renameSync(held,original) }
  await refuse('input traversal','INVALID_REQUEST',{...request(),scene_ref:'assets/../scene.json'})
  await refuse('output traversal','INVALID_REQUEST',request('sample','../../outside'))
  await refuse('absolute source','INVALID_REQUEST',{...request(),scene_ref:original})
  await refuse('revision mismatch','REVISION_MISMATCH',{...request(),scene_revision:'0'.repeat(64)})
  await refuse('unknown request version','INVALID_REQUEST',{...request(),schema_version:'2'})
  for(const [label,code] of Object.entries({
    changed:'INPUT_CHANGED','changed-asset':'INPUT_CHANGED',frame:'UNSUPPORTED_FRAME',
    'vertical-datum':'UNSUPPORTED_FRAME',geographic:'UNSUPPORTED_FRAME','mixed-asset-frame':'UNSUPPORTED_FRAME',
    'zero-camera':'INVALID_CAMERA','parallel-camera':'INVALID_CAMERA',fov:'INVALID_CAMERA',
    'duplicate-layer':'INVALID_LAYER','bad-translation':'INVALID_LAYER','remote-layer':'INVALID_LAYER',
    version:'INVALID_SCENE',unlisted:'CLOSURE_MISMATCH',unused:'CLOSURE_MISMATCH',missing:'PATH_DENIED',
    empty:'INVALID_SCENE',malformed:'INVALID_GLB',external:'EXTERNAL_RESOURCE','missing-texture':'UNSUPPORTED_GLB',
    cycle:'INVALID_GLB','no-copy':'COPY_NOT_APPROVED','bad-json':'INVALID_JSON',oversized:'BUDGET_EXCEEDED',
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
    await refuse('running scene worker cancellation','CANCELLED|aborted',request('many','cancelled'),current,stop.signal)
    await watch
    assert(worker && stop.signal.aborted && exit && await exit)
    assert.equal(proc(worker.pid,'status'),'')
    report.checks.cancelledWorkerExited=true
    report.checks.activeWorker=worker
  } finally { ctx.subprocess.spawn=spawn }
  assert.deepEqual(readdirSync(runs),[])
  const assertClean=()=>assert(!readdirSync(tmpdir()).some(entry=>entry.startsWith(pluginName+'-')))
  assertClean()
  const callArgs=request('sample','composed')
  const {result,id}=await call(callArgs)
  assert.equal(result.isError,false,JSON.stringify(result))
  const summary=result.value
  const detail=read(join(workspace,summary.scene_ref))
  const receipt=read(join(workspace,summary.receipt_ref))
  assert.deepEqual(summary.counts,{layers:3,visibleLayers:2,inputResources:3,resources:2})
  assert.deepEqual(summary.frame,{id:'LOCAL:SceneFixture',kind:'LOCAL_UNREFERENCED',unit:'m',upAxis:'Z',
    horizontalDatum:null,verticalDatum:null})
  assert.deepEqual(summary.qc,{resourceClosure:'PASS',camera:'PASS',geometryConformance:'NOT_EVALUATED',
    georeferencingAccuracy:'NOT_EVALUATED',renderCompatibility:'NOT_EVALUATED'})
  assert.deepEqual(detail.layers.map(layer=>[layer.id,layer.translationM,layer.visible]),[
    ['Building',[120.25,-40,3],true],['Reference',[-8,6.5,-1],false],['Duplicate',[0,10,2],true],
  ])
  assert.equal(detail.layers[0].resource,detail.layers[2].resource)
  assert.notEqual(detail.layers[0].resource,detail.layers[1].resource)
  assert.deepEqual(detail.camera.positionM,[3,-4,12])
  assert.equal(detail.camera.verticalFovDeg,48)
  assert.equal(receipt.sessionId,current.session.id)
  assert.equal(receipt.callId,id)
  assert.equal(receipt.input.revision,callArgs.scene_revision)
  assert.equal(receipt.input.sha256,before[callArgs.scene_ref])
  for(const [file,info] of Object.entries(receipt.outputs)) {
    const data=readFileSync(join(workspace,summary.receipt_ref,'..',file))
    assert.deepEqual(info,{bytes:data.length,sha256:sha(data)})
  }
  const previous=readFileSync(join(workspace,summary.receipt_ref))
  await refuse('protect previous result','OUTPUT_CONFLICT',callArgs)
  assert(readFileSync(join(workspace,summary.receipt_ref)).equals(previous))
  assert.deepEqual(hashes(),before)
  assert.deepEqual(goodAssetHashes(),assetsBefore)
  assert.deepEqual(readdirSync(runs),['composed'])
  report.checks.summary=summary
  assertClean()
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(),[])
  report.checks.disposed=true
  report.status='PASS'
})
