/** Packed classification plugin on real native services; no other GIS plugin mounted. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { parseReceipt } from './validation-schema.js'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import SessionStore from '@deepseek-ai/dsh-session'
const Plugin = await import('@deepseek-ai/dsh-gis-raster-classification')
const python=process.env.GIS_TEST_PYTHON, payload=process.env.GIS_TEST_PAYLOAD, evidence=process.env.GIS_TEST_EVIDENCE
if(!python||!payload||!evidence)throw new Error('Explicit Python, payload and evidence required')
assert.equal(import.meta.resolve('@deepseek-ai/dsh-gis-raster-classification'),process.env.GIS_TEST_PACKAGE_ENTRY)
const configFor=root=>({python,trustedRoots:[root],maxFileBytes:16777216,maxCells:100000,maxRegions:10000,maxTempBytes:67108864,memoryBytes:1073741824,timeoutMs:30000})
const request=output=>({input:'input.tif',output,band:1,mode:'INTERVAL_CLASSIFY',breaks:[0,2,4],classes:[7,9],connectivity:null,minimumRegionPixels:1,intervalRule:'LEFT_CLOSED_RIGHT_OPEN_LAST_CLOSED',outOfRange:'NODATA',nodataPolicy:'PRESERVE_AS_NODATA'})
const digest=data=>createHash('sha256').update(data).digest('hex')
async function services(ctx){for(const service of [SystemPrompt,ToolRuntime,NativeToolExecutor,LocalSubprocessRuntime,SessionStore])await ctx.plugin(service)}
function caller(ctx,root){
  const session=ctx.sessions.create(undefined,{meta:{cwd:root}}),agent={id:session.id,session,ctx};let index=0
  return async(args,signal=new AbortController().signal,carrier=agent)=>{
    const batch=await ctx.tools.execute({calls:[{type:'tool-call',id:`classification-${++index}`,name:'raster.classify_regions',arguments:JSON.stringify(args)}],...(carrier?{agent:carrier}:{}),signal})
    return batch.results[0].result
  }
}
async function fixture(ctx,root){
  const program = `from osgeo import gdal, osr
import struct
gdal.UseExceptions()
s = osr.SpatialReference()
s.ImportFromEPSG(4326)
for name, width, height, dtype in [('input.tif', 6, 1, gdal.GDT_Float64), ('wide.tif', 513, 512, gdal.GDT_Float32)]:
    d = gdal.GetDriverByName('GTiff').Create(name, width, height, 1, dtype)
    d.SetGeoTransform((0, 1, 0, 1, 0, -1))
    d.SetProjection(s.ExportToWkt())
    band = d.GetRasterBand(1)
    if name == 'input.tif':
        band.SetNoDataValue(-9999)
        band.WriteRaster(0, 0, 6, 1, struct.pack('<6d', 0, 1, 2, 3, 4, -9999))
    else:
        band.Fill(1)
    d.Close()`
  const h=ctx.subprocess.spawn({argv:[python,'-I','-B','-c',program],cwd:root,graceMs:100,env:{GDAL_DRIVER_PATH:'disable',GDAL_PYTHON_DRIVER_PATH:'disable',GDAL_PAM_ENABLED:'NO',OPENBLAS_NUM_THREADS:'1',OMP_NUM_THREADS:'1'},stdio:{stdin:'ignore',stdout:{maxBytes:4096},stderr:{maxBytes:4096}}})
  assert.equal((await h.done).exitCode,0);assert.equal(await h.waitForExit(),true)
}
async function workerPid(job){
  const deadline=Date.now()+5000
  while(Date.now()<deadline){
    for(const entry of await readdir('/proc')){
      if(!/^\d+$/.test(entry))continue
      let command
      try{command=await readFile(`/proc/${entry}/cmdline`,'utf8')}catch(error){if(['ENOENT','ESRCH','EACCES'].includes(error.code))continue;throw error}
      if(command.split('\0').includes(job))return Number(entry)
    }
    await delay(2)
  }
  throw new Error('Worker PID rendezvous failed')
}

test('packed native registration, actual GDAL execution, strict schema, render, authorization and disposal',{timeout:60000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'classification-native-')),ctx=new Context(),records=[]
  try{
    await services(ctx);await fixture(ctx,root)
    const plugin=ctx.plugin(Plugin,configFor(root));await plugin
    assert.deepEqual(ctx.tools.schemas().map(t=>t.name),['raster.classify_regions'])
    const call=caller(ctx,root),before=await readFile(join(root,'input.tif'))
    const interval=await call(request('classified.tif'));assert.equal(interval.isError,false,JSON.stringify(interval))
    assert.equal(interval.value.algorithm.name,'GDAL raster reclassify');assert.equal(interval.value.qc.validPixels,5)
    assert.deepEqual(interval.value.qc.classCounts,[{code:7,pixels:2},{code:9,pixels:3}])
    assert.equal(interval.value.output.sha256,digest(await readFile(join(root,'classified.tif'))))
    const region=await call({...request('regions.tif'),input:'classified.tif',mode:'CONNECTED_REGIONS',breaks:[],classes:[],connectivity:8})
    assert.equal(region.isError,false,JSON.stringify(region));assert.equal(region.value.qc.componentCount,2)
    records.push(interval.value,region.value)
    for(const args of [{},{...request('invalid.tif'),extra:true},{...request('invalid.tif'),band:1.5},{...request('invalid.tif'),classes:[0,2]},{...request('invalid.tif'),connectivity:6},{...request('invalid.tif'),minimumRegionPixels:2},{...request('invalid.tif'),input:'../input.tif'},{...request('invalid.tif'),input:'/tmp/input.tif'},{...request('invalid.tif'),input:'https://example.com/input.tif'},request('classified.tif')]){
      const r=await call(args);assert.equal(r.isError,true,JSON.stringify(args));records.push({args,result:r})
    }
    assert.equal((await call(request('invalid.tif'),undefined,null)).isError,true)
    let spawned=false;const original=ctx.subprocess.spawn.bind(ctx.subprocess);ctx.subprocess.spawn=(...args)=>{spawned=true;return original(...args)}
    const deny=ctx.on('tools/pre-execute',()=>({kind:'deny',reason:'classification host permission denied'}))
    assert.equal((await call(request('denied.tif'))).isError,true);assert.equal(spawned,false);deny();ctx.subprocess.spawn=original
    assert.equal(digest(await readFile(join(root,'input.tif'))),digest(before))
    const snapshot={tools:ctx.tools.schemas(),interval:{status:interval.value.status,qc:interval.value.qc,algorithm:interval.value.algorithm.name,scienceStatus:interval.value.scienceStatus,limitations:interval.value.limitations},region:{status:region.value.status,qc:region.value.qc,algorithm:region.value.algorithm.name}}
    await writeFile(join(evidence,'model-output.actual.json'),JSON.stringify(snapshot,null,2)+'\n')
    assert.deepEqual(snapshot,JSON.parse(await readFile(new URL('./model-output.snapshot.json',import.meta.url),'utf8')))
    await writeFile(join(evidence,'native-oracles.json'),JSON.stringify({resolved:import.meta.resolve('@deepseek-ai/dsh-gis-raster-classification'),records},null,2)+'\n')
    await plugin.dispose();assert.equal(ctx.tools.schemas().length,0);assert.equal((await call(request('after.tif'))).isError,true)
  }finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})}
})

test('actual child cancellation, timeout and dispose reach exit and cleanup',{timeout:60000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'classification-lifecycle-')),ctx=new Context(),records=[]
  try{
    await services(ctx);await fixture(ctx,root);const call=caller(ctx,root),original=ctx.subprocess.spawn.bind(ctx.subprocess)
    for(const mode of ['cancel','timeout','dispose']){
      let resolveReady;const ready=new Promise(resolve=>{resolveReady=resolve})
      ctx.subprocess.spawn=spec=>{
        const module=spec.argv[3],job=spec.argv.at(-1)
        const rendezvous='import os,signal,runpy,sys; os.kill(os.getpid(),signal.SIGSTOP); sys.argv=[sys.argv[1],"--job",sys.argv[2]]; runpy.run_path(sys.argv[0],run_name="__main__")'
        const handle=original({...spec,argv:[python,'-I','-B','-c',rendezvous,module,job]});resolveReady({handle,job});return handle
      }
      const plugin=ctx.plugin(Plugin,{...configFor(root),timeoutMs:mode==='timeout'?2000:30000});await plugin
      const abort=new AbortController(),pending=call(request(mode+'.tif'),abort.signal)
      const {handle,job}=await ready,pid=await workerPid(job)
      const deadline=Date.now()+5000
      while(!(await readFile(`/proc/${pid}/status`,'utf8')).includes('State:\tT')){if(Date.now()>deadline)throw new Error('No stop rendezvous');await delay(2)}
      const resume=setTimeout(()=>{try{process.kill(pid,'SIGCONT')}catch(error){if(error.code!=='ESRCH')throw error}},5000);resume.unref()
      let disposal
      if(mode==='cancel')abort.abort()
      if(mode==='dispose')disposal=plugin.dispose()
      const r=await pending;await disposal;clearTimeout(resume)
      assert.equal(r.isError,true);assert.match(JSON.stringify(r),mode==='timeout'?/TIMEOUT/:/CANCELLED|abort|cancel/i)
      assert.equal(await handle.waitForExit(),true);assert.throws(()=>process.kill(pid,0),{code:'ESRCH'})
      await assert.rejects(readFile(job),{code:'ENOENT'});await assert.rejects(readFile(join(root,mode+'.tif')),{code:'ENOENT'})
      assert.ok(!(await readdir(root)).some(n=>n.startsWith('classification-')))
      await plugin.dispose();ctx.subprocess.spawn=original;assert.equal(ctx.tools.schemas().length,0)
      records.push({mode,pid,trueExit:true,pidAbsent:true,jobRemoved:true,noPublication:true,result:r})
    }
    await writeFile(join(evidence,'pid-lifecycle.json'),JSON.stringify({records},null,2)+'\n')
  }finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})}
})

test('Loader rolls back partial registration and reloads both budget profiles from the tarball', async () => {
  const root = await mkdtemp(join(tmpdir(), 'classification-loader-'))
  const ctx = new Context()
  const legacy = { ...configFor(root), maxCells: 262144, maxTempBytes: 134217728, memoryBytes: 2147483648 }
  const expanded = { ...legacy, maxFileBytes: 268435456, maxTempBytes: 536870912, maxIntervalCells: 9000000 }
  const entry = process.env.GIS_TEST_PACKAGE_ENTRY
  const id = 'gis-raster-classification'
  const schemas = () => ctx.tools.schemas().map(tool => tool.name)
  try {
    await services(ctx)
    await ctx.plugin(Loader, { baseUrl: import.meta.url })
    const load = async (config, name = entry) => {
      await ctx.loader.root.update([{ id, name, config }])
      await ctx.loader.await()
      return ctx.loader.resolve(id).fiber.await()
    }
    const unload = async () => {
      await ctx.loader.update(id, { disabled: true })
      await ctx.loader.root.update([])
      await ctx.loader.await()
      assert.deepEqual(schemas(), [])
    }
    let first
    ctx.loader.builtins.conflictingClassification = {
      inject: Plugin.inject,
      apply(context, settings) {
        Plugin.apply(context, settings)
        first = schemas()
        Plugin.apply(context, settings)
      },
    }
    await assert.rejects(load(legacy, 'cordis:conflictingClassification'), /raster\.classify_regions/)
    assert.deepEqual(first, ['raster.classify_regions'])
    assert.deepEqual(schemas(), [])
    await unload()
    for (const field of ['maxCells', 'maxIntervalCells', 'maxFileBytes', 'maxTempBytes', 'maxRegions']) {
      const invalid = field === 'maxIntervalCells' ? Number.MAX_SAFE_INTEGER + 1 : expanded[field] + 1
      await assert.rejects(load({ ...expanded, [field]: invalid }), new RegExp(field))
      await unload()
    }
    await fixture(ctx, root)
    const call = caller(ctx, root)
    const wide = { ...request('wide-out.tif'), input: 'wide.tif' }
    await load(legacy)
    assert.deepEqual(schemas(), ['raster.classify_regions'])
    const small = await call(request('small.tif'))
    assert.equal(small.isError, false)
    const denied = await call(wide)
    assert.match(JSON.stringify(denied), /RESOURCE_LIMIT/)
    await unload()
    await load(expanded)
    assert.deepEqual(schemas(), ['raster.classify_regions'])
    const accepted = await call(wide)
    assert.equal(accepted.isError, false, JSON.stringify(accepted))
    assert.equal(accepted.value.qc.totalPixels, 513 * 512)
    assert.throws(() => parseReceipt(accepted.value, wide, { ...expanded, maxIntervalCells: 262144 }), { code: 'OUTPUT_QC_FAILED' })
    assert.throws(() => parseReceipt({ ...accepted.value, limitations: ['x'.repeat(524288)] }, wide, expanded), { code: 'OUTPUT_QC_FAILED' })
    const duplicate = await call(wide)
    assert.match(JSON.stringify(duplicate), /OUTPUT_EXISTS/)
    assert.equal(digest(await readFile(join(root, wide.output))), accepted.value.output.sha256)
    const region = await call({ ...wide, output: 'regions.tif', mode: 'CONNECTED_REGIONS', connectivity: 4, breaks: [], classes: [] })
    assert.match(JSON.stringify(region), /RESOURCE_LIMIT/)
    await unload()
    await load(expanded)
    assert.deepEqual(schemas(), ['raster.classify_regions'])
    await unload()
    assert.deepEqual((await readdir(root)).sort(), ['input.tif', 'small.tif', 'wide-out.tif', 'wide.tif'])
    await writeFile(join(evidence, 'loader.json'), JSON.stringify({ entry, legacy, expanded, first, small, denied, accepted, duplicate, region, after: schemas() }, null, 2))
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
