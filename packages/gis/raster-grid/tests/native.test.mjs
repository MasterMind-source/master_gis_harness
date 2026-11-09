/** Consume the packed grid plugin through real Loader, ToolsService and Session services. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include, { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import yaml from 'js-yaml'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import SessionStore from '@deepseek-ai/dsh-session'
import * as RasterIO from '@deepseek-ai/dsh-gis-raster-io'
const Plugin = await import('@deepseek-ai/dsh-gis-raster-grid')
const python = process.env.GIS_TEST_PYTHON, payload = process.env.GIS_TEST_PAYLOAD, evidence = process.env.GIS_TEST_EVIDENCE
if (!python || !payload || !evidence) throw new Error('Approved Python, packed payload and evidence directory required')
assert.equal(import.meta.resolve('@deepseek-ai/dsh-gis-raster-grid'), process.env.GIS_TEST_PACKAGE_ENTRY)
const digest = data => createHash('sha256').update(data).digest('hex')
const configFor = root => ({ python, trustedRoots: [root], maxFileBytes: 67108864, maxCells: 10000000, maxBands: 8, maxTempBytes: 268435456, memoryBytes: 1073741824, warpMemoryBytes: 16777216, timeoutMs: 30000, gridTolerancePixels: 1e-9 })
async function services(ctx) { for (const service of [SystemPrompt, ToolRuntime, NativeToolExecutor, LocalSubprocessRuntime, SessionStore]) await ctx.plugin(service) }
function caller(ctx, root) {
  const session = ctx.sessions.create(undefined, { meta: { cwd: root } }), agent = { id: session.id, session, ctx }
  let id = 0
  return async (name, args, signal = new AbortController().signal, carrier = agent) => {
    const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: `grid-${++id}`, name, arguments: JSON.stringify(args) }], ...(carrier ? { agent: carrier } : {}), signal })
    return batch.results[0].result
  }
}
const warp = output => ({ input:'input.tif',reference:'reference.tif',output,resampling:'nearest',dataKind:'continuous',coverage:'require-full' })
const pair = output => ({ target:'input.tif',reference:'input.tif',output,mode:'align',resampling:'nearest',dataKind:'continuous' })
async function workerPid(job) {
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    for (const entry of await readdir('/proc')) {
      if (!/^\d+$/.test(entry)) continue
      let command
      try { command = await readFile(`/proc/${entry}/cmdline`, 'utf8') } catch (error) { if (['ENOENT','ESRCH','EACCES'].includes(error.code)) continue; throw error }
      if (command.split('\0').includes(job)) return Number(entry)
    }
    await delay(2)
  }
  throw new Error('Worker PID rendezvous failed')
}
function absent(pid) { assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }) }

test('packed Loader composition, unique co-loaded owners, actual executor success, policy/errors, hashes and descriptor compatibility', {timeout:60000}, async () => {
  const root = await mkdtemp(join(tmpdir(),'grid-loader-')), ctx = new Context(), records=[]
  try {
    await services(ctx)
    const config=configFor(root), call=caller(ctx,root)
    const bytes=await readFile(new URL('./data/public/byte.tif',import.meta.url))
    await writeFile(join(root,'input.tif'),bytes); await writeFile(join(root,'reference.tif'),bytes)
    const profile=JSON.parse(await readFile(join(payload,'examples/profile.json'),'utf8'))
    const manifest=JSON.parse(await readFile(join(payload,'package.json'),'utf8'))
    const patch=yaml.load(await readFile(join(payload,manifest.dsh.bundle.patch),'utf8'),{schema:entryListSchema})
    assert.deepEqual(profile.dsh.profile.bundles,['@deepseek-ai/dsh-gis-raster-grid'])
    assert.equal(patch.length,1);assert.equal(patch[0].disabled,true)
    const filename=join(root,'cordis.yml')
    await writeFile(filename,yaml.dump([{...patch[0],disabled:false,config},{id:'io',name:'@deepseek-ai/dsh-gis-raster-io',config:{python,trustedRoots:[root],maxFileBytes:config.maxFileBytes,maxCells:config.maxCells,memoryBytes:config.memoryBytes,timeoutMs:30000}}]))
    await ctx.plugin(Loader,{baseUrl:pathToFileURL(join(payload,'package.json')).href})
    ctx.loader.builtins.include=Include
    const imports=[]
    ctx.loader.internal={version:'v2',async import(specifier){imports.push(specifier);return import(specifier)}}
    await ctx.loader.create({name:'cordis:include',config:{path:pathToFileURL(filename).href}});await ctx.loader.await()
    assert.deepEqual(imports,['@deepseek-ai/dsh-gis-raster-grid','@deepseek-ai/dsh-gis-raster-io'])
    for(const name of ['raster.inspect','raster.prepare_pair','raster.warp_to_grid']) assert.equal(ctx.tools.schemas().filter(t=>t.name===name).length,1)
    const inspect=await call('raster.inspect',{input:'input.tif'});assert.equal(inspect.isError,false,JSON.stringify(inspect))
    const checked=await call('raster.prepare_pair',pair('checked'));assert.equal(checked.isError,false,JSON.stringify(checked));assert.equal(checked.value.imageCreated,false)
    assert.deepEqual(checked.value.target,inspect.value)
    const warped=await call('raster.warp_to_grid',warp('warped'));assert.equal(warped.isError,false,JSON.stringify(warped))
    assert.equal(warped.value.imageCreated,true);assert.equal(warped.value.qc.validPixelsPerBand[0],400)
    assert.equal(warped.value.qc.CONTENT_REGISTRATION,'UNVERIFIED')
    const image=await readFile(join(root,warped.value.output.image));assert.equal(digest(image),warped.value.files[0].sha256)
    const delivered=await call('raster.inspect',{input:'warped/image.tif'});assert.equal(delivered.isError,false,JSON.stringify(delivered))
    for (const key of ['width','height','bandCount','transform','crsWkt','bands']) assert.deepEqual(delivered.value[key],warped.value.prepared[key])
    assert.equal(digest(await readFile(join(root,'input.tif'))),digest(bytes))
    records.push({inspect:inspect.value,pair:checked.value,warp:warped.value,delivered:delivered.value})
    // Real output operation with public pixels: nearest on exact grid is an identity oracle.
    const handle=ctx.subprocess.spawn({argv:[python,'-I','-B','-c',`from osgeo import gdal; a=gdal.Open(${JSON.stringify(join(root,'input.tif'))}); b=gdal.Open(${JSON.stringify(join(root,'warped/image.tif'))}); assert a.ReadRaster()==b.ReadRaster(); print('public nearest identity: 400 exact bytes')`],cwd:root,graceMs:100,env:{GDAL_DRIVER_PATH:'disable',GDAL_PYTHON_DRIVER_PATH:'disable',OPENBLAS_NUM_THREADS:'1',OMP_NUM_THREADS:'1'},stdio:{stdin:'ignore',stdout:{maxBytes:4096},stderr:{maxBytes:4096}}})
    assert.equal((await handle.done).exitCode,0);assert.equal(await handle.waitForExit(),true)
    for(const [name,args] of [['raster.warp_to_grid',warp('warped')],['raster.warp_to_grid',{...warp('invalid'),input:'../input.tif'}],['raster.warp_to_grid',{...warp('invalid'),dataKind:'categorical',resampling:'bilinear'}],['raster.prepare_pair',{...pair('invalid'),extra:true}]]) assert.equal((await call(name,args)).isError,true)
    const categorical=await call('raster.warp_to_grid',{...warp('categorical-invalid'),dataKind:'categorical',resampling:'bilinear'})
    assert.equal(categorical.isError,true)
    assert.match(JSON.stringify(categorical),/RESAMPLING/)
    assert.match(JSON.stringify(categorical),/Categorical data requires nearest/)
    assert.doesNotMatch(JSON.stringify(categorical),/Invalid worker refusal/)
    assert.equal((await call('raster.warp_to_grid',warp('invalid'),undefined,null)).isError,true)
    let spawned=false;const original=ctx.subprocess.spawn.bind(ctx.subprocess);ctx.subprocess.spawn=(...args)=>{spawned=true;return original(...args)}
    const policy=ctx.on('tools/pre-execute',()=>({kind:'deny',reason:'test host policy denial'}))
    const denied=await call('raster.warp_to_grid',warp('denied'));assert.equal(denied.isError,true);assert.match(JSON.stringify(denied),/host policy denial/);assert.equal(spawned,false);policy();ctx.subprocess.spawn=original
    const snapshot={
      tools:ctx.tools.schemas().filter(t=>['raster.prepare_pair','raster.warp_to_grid'].includes(t.name)),
      pair:{execution:checked.value.execution,imageCreated:checked.value.imageCreated,prepared:checked.value.prepared,qc:checked.value.qc,warnings:checked.value.warnings,limitations:checked.value.limitations},
      warp:{execution:warped.value.execution,imageCreated:warped.value.imageCreated,qc:warped.value.qc,warnings:warped.value.warnings,limitations:warped.value.limitations,grid:{width:warped.value.prepared.width,height:warped.value.prepared.height,transform:warped.value.prepared.transform},science:warped.value.prepared.science}
    }
    await writeFile(join(evidence,'model-output.actual.json'),JSON.stringify(snapshot,null,2)+'\n')
    assert.deepEqual(snapshot,JSON.parse(await readFile(new URL('./model-output.snapshot.json',import.meta.url),'utf8')))
    const tools=ctx.tools;await ctx.fiber.dispose();for(const name of ['raster.inspect','raster.prepare_pair','raster.warp_to_grid']) assert.ok(!tools.schemas().some(t=>t.name===name))
    await writeFile(join(evidence,'loader-oracles.json'),JSON.stringify({imports,resolved:import.meta.resolve('@deepseek-ai/dsh-gis-raster-grid'),profile,patch,records,publicPixelOracle:'400 exact bytes unchanged'},null,2)+'\n')
  } finally {await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})}
})

test('live worker cancellation, timeout and disposal await true exit and remove private files', {timeout:60000}, async()=>{
  const root=await mkdtemp(join(tmpdir(),'grid-lifecycle-')),ctx=new Context(),records=[]
  try {
    await services(ctx);const config=configFor(root),call=caller(ctx,root)
    const bytes=await readFile(new URL('./data/public/byte.tif',import.meta.url));await writeFile(join(root,'input.tif'),bytes);await writeFile(join(root,'reference.tif'),bytes)
    const original=ctx.subprocess.spawn.bind(ctx.subprocess)
    for(const mode of ['cancel','timeout','dispose']) {
      let readyResolve;const ready=new Promise(resolve=>{readyResolve=resolve})
      ctx.subprocess.spawn=spec=>{
        // Stop the actual worker PID before Python module loading; prevents tiny fixtures committing before /proc discovery.
        const module=spec.argv[3], job=spec.argv.at(-1)
        const rendezvous='import os,signal,runpy,sys; os.kill(os.getpid(),signal.SIGSTOP); sys.argv=[sys.argv[1],"--job",sys.argv[2]]; runpy.run_path(sys.argv[0],run_name="__main__")'
        const handle=original({...spec,argv:[python,'-I','-B','-c',rendezvous,module,job]})
        readyResolve({handle,job});return handle
      }
      const plugin=ctx.plugin(Plugin,{...config,timeoutMs:mode==='timeout'?1500:30000});await plugin
      const abort=new AbortController();const pending=call('raster.warp_to_grid',warp(mode),abort.signal)
      const {handle,job}=await ready;const pid=await workerPid(job)
      const stoppedDeadline=Date.now()+3000
      while(!(await readFile(`/proc/${pid}/status`,'utf8')).includes('State:\tT')) {
        if(Date.now()>stoppedDeadline) throw new Error('Worker did not reach stopped rendezvous')
        await delay(2)
      }
      const resume=setTimeout(()=>{try{process.kill(pid,'SIGCONT')}catch(error){if(error.code!=='ESRCH')throw error}},4000);resume.unref()
      let disposal
      if(mode==='cancel')abort.abort()
      if(mode==='dispose')disposal=plugin.dispose()
      const result=await pending;await disposal;clearTimeout(resume)
      assert.equal(result.isError,true);assert.match(JSON.stringify(result),mode==='timeout'?/TIMEOUT/:/CANCELLED|abort|cancel/i)
      assert.equal(await handle.waitForExit(),true);absent(pid);await assert.rejects(readFile(job),{code:'ENOENT'})
      assert.ok(!(await readdir(root)).includes(mode),mode);assert.ok(!(await readdir(root)).some(n=>n.startsWith('.raster-grid-')))
      await plugin.dispose();ctx.subprocess.spawn=original
      assert.ok(!ctx.tools.schemas().some(t=>t.name==='raster.warp_to_grid'))
      records.push({mode,pid,aliveBeforeInterruption:true,trueExit:true,pidAbsent:true,jobRemoved:true,noPublication:true,result})
    }
    await writeFile(join(evidence,'pid-lifecycle.json'),JSON.stringify({records},null,2)+'\n')
  } finally {await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})}
})
