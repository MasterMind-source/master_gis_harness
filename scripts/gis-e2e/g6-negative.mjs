/** Interrupt live G6 workers before the sandbox transaction can publish any bytes. */
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {existsSync,readFileSync,readdirSync,watch} from 'node:fs'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {withSandbox} from '@deepseek-ai/dsh-gis-sandbox-runner'
import {engineHost} from './engines.mjs'
import table from './g6.json' with {type:'json'}

const docker=(...args)=>execFileSync('docker',args,{encoding:'utf8',timeout:15000}).trim()
const peers=()=>docker('exec',process.env.GIS_G6_ADMIN,'psql','-XAtw','-h','/pg','-U','fixture_admin','-d','gis_harness',
  '-c',"SELECT pid FROM pg_stat_activity WHERE usename='gis_points_reader' AND application_name='g6-negative'")
const read=path=>readFileSync(path,'utf8').trim()
function tree(pid) {
  assert(pid>1)
  const children=read('/proc/'+pid+'/task/'+pid+'/children').split(' ').filter(Boolean)
  return [{pid,command:read('/proc/'+pid+'/comm'),state:read('/proc/'+pid+'/status').match(/State:\s+(\w)/)[1]},
    ...children.flatMap(child=>tree(Number(child)))]
}

async function interrupt(row,reason) {
  const engine=row.id
  const local=['grass','spatial'].includes(engine)
  const postgis=engine==='postgis'
  process.env.GIS_SANDBOX_MODE=local?'L1_BWRAP':'L1_OCI'
  const root=await mkdtemp(join(tmpdir(),'gis-g6-'))
  const events=[]
  const observer=watch(root,(_,name)=>{if(name==='published') events.push(name)})
  const evidence={engine,reason,root,mode:process.env.GIS_SANDBOX_MODE}
  try {
    const {config}=await engineHost(root,root,[row])
    const [[id,options]]=Object.entries(config)
    const source=resolve(import.meta.dirname,'../../packages/gis',id,'src')
    const resources=[]
    const spec={root,worker:join(import.meta.dirname,'g6-hold.py'),resources,inputs:[],
      inputBytes:1048576,outputBytes:8388608,stdoutBytes:65536,
      destination:{path:'published',directory:true,files:['partial','ready']}}
    if (postgis) spec.postgis={socket:options.socketPath,port:5432}
    else if (engine==='spatial') spec.inputs.push({path:'areas.gpkg',name:'areas.gpkg',maxBytes:1048576})
    else {
      const [input]=options.datasets
      resources.push(join(source,'backend.py'))
      spec.inputs.push({path:input.path,name:'source.tif',sha256:input.sha256,maxBytes:1048576})
      if (engine==='grass') spec.grassCrs='EPSG:26918'
      else {
        spec.deployment={kind:engine,root:options.backendRoot ?? options.backendBinary}
        if (engine==='saga') spec.image='gis-oci-saga'
        if (engine==='otb') resources.push(join(source,'backend-files.json'))
        if (engine==='whitebox') resources.push(join(source,'settings.json'))
      }
    }
    const baseline=readdirSync(root)
    const volumes=docker('volume','ls','-q').split('\n').sort()
    const controller=new AbortController()
    const signal=reason==='cancel'?controller.signal:AbortSignal.timeout(3500)
    const start=performance.now()
    let triggered
    signal.addEventListener('abort',()=>{
      triggered=performance.now()
      evidence.signal=signal.reason.name
    },{once:true})
    await assert.rejects(withSandbox(spec,signal,async job=>{
      if (options.datasets) await job.prepare('request.json',JSON.stringify({...row.tools[0].args,maxCells:262144}))
      const pending=job.run({engine})
      const settled=pending.then(()=>true,()=>true)
      const marker=join(job.output,'ready')
      while (!existsSync(marker)) {
        if (existsSync(join(job.output,'diagnostic'))) {
          console.error(read(join(job.output,'diagnostic')))
          await settled
          throw new Error('Engine hold failed')
        }
        if (await Promise.race([settled,delay(10,false)])) {
          await pending
          throw new Error('Worker exited before staging')
        }
        if (performance.now()-start>10000) {
          controller.abort()
          await settled
          throw new Error('Worker did not stage a file')
        }
      }
      try {
        evidence.marker=JSON.parse(read(marker))
        assert.equal(evidence.marker.engine,engine)
        assert.equal(read(join(job.output,'partial')),'unpublished')
        assert(!existsSync(join(root,'published')))
        evidence.task=readdirSync(root).find(name=>name.startsWith('.gis-task-')).slice(1)
        const helper=Number(job.output.split('/')[2])
        evidence.helper=helper
        if (local) evidence.tree=tree(helper)
        else {
          const [item]=JSON.parse(docker('inspect',evidence.task))
          assert(item.State.Running)
          evidence.image=item.Config.Image
          evidence.digest=item.Image
          evidence.container=item.Id
          evidence.mounts=item.Mounts.map(({Destination,RW,Name})=>({Destination,RW,Name}))
          assert.equal(item.Config.User,'1000:1000')
          assert.equal(evidence.image,engine==='saga'?'gis-oci-saga:v7':'gis-oci-cpu:v7')
          if (postgis) {
            assert(evidence.mounts.some(m=>m.Destination==='/pg'&&!m.RW&&volumes.includes(m.Name)))
            assert.equal(peers(),String(evidence.marker.backendPid))
          }
          evidence.tree=tree(item.State.Pid)
        }
        assert(evidence.tree.length>=2)
        if (options.datasets) assert(evidence.tree.some(p=>p.state==='T'))
        assert(!signal.aborted)
        if (reason==='cancel') controller.abort()
      } finally {
        if (!signal.aborted) controller.abort()
        await settled
      }
      return pending
    }),{code:'CANCELLED'})
    const ended=performance.now()
    assert.equal(evidence.signal,reason==='cancel'?'AbortError':'TimeoutError')
    assert(evidence.marker && evidence.tree)
    evidence.elapsedMs=Math.round(ended-start)
    evidence.reapMs=Math.ceil(ended-triggered)
    evidence.remainingPids=[evidence.helper,...evidence.tree.map(p=>p.pid)].filter(pid=>existsSync('/proc/'+pid))
    assert.deepEqual(evidence.remainingPids,[])
    assert.deepEqual(readdirSync(root),baseline)
    assert.equal(docker('ps','-aq','--filter','name='+evidence.task),'')
    assert.deepEqual(docker('volume','ls','-q').split('\n').sort(),volumes)
    if (!local) {
      const lifecycle=docker('events','--since','2m','--until',new Date().toISOString(),
        '--filter','container='+evidence.container,'--format','{{json .}}').split('\n').map(line=>JSON.parse(line))
      evidence.events=lifecycle.map(e=>({action:e.Action,timeNano:e.timeNano,exit:e.Actor.Attributes.exitCode}))
      assert(evidence.events.some(e=>e.action==='die'&&e.exit==='137'))
      assert(evidence.events.some(e=>e.action==='destroy'))
    }
    if (postgis) {
      evidence.remainingPeer=peers()
      assert.equal(evidence.remainingPeer,'')
    }
    assert.deepEqual(events,[])
    evidence.partialPublications=events.length
  } finally {
    observer.close()
    await rm(root,{recursive:true,force:true})
  }
  assert(!existsSync(root))
  console.log(JSON.stringify({...evidence,passed:true}))
}

const ids=process.argv.slice(2)
assert(ids.length>0 && ids.every(id=>table.some(row=>row.id===id)))
for (const row of table) {
  if (!ids.includes(row.id)) continue
  for (const reason of ['timeout','cancel']) await interrupt(row,reason)
}
