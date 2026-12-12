import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { PluginPackages } from '@deepseek-ai/dsh-app-boot'

const name='@deepseek-ai/dsh-gis-stat-pattern'
const weightsTool='spatial.weights.inspect'
const moranTool='spatial.pattern.analyze'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const oracle=JSON.parse(readFileSync('oracle.json','utf8'))

test('published PySAL tools inspect and analyze Columbus without changing source assets',async t=>{
  const ctx=new Context()
  const checks=[]
  const report={status:'FAIL',package:import.meta.resolve(name),checks}
  t.after(async()=>{
    await ctx.fiber.dispose()
    writeFileSync(process.env.GIS_STAT_HOST_REPORT,JSON.stringify(report,null,2)+'\n')
  })
  const workspace=resolve('workspace')
  const outside=resolve('outside')
  mkdirSync(outside)
  symlinkSync(join(workspace,'columbus.gpkg'),join(outside,'reference.gpkg'))
  symlinkSync(join(outside,'reference.gpkg'),join(workspace,'alias.gpkg'))
  const dataset=id=>({id,path:id+'.gpkg',layer:'areas',idField:'POLYID',valueFields:['CRIME']})
  const entries=[
    {id:'session',name:'@deepseek-ai/dsh-session'},
    {id:'session-projection',name:'@deepseek-ai/dsh-session-projection'},
    {id:'system-prompt',name:'@deepseek-ai/dsh-system-prompt'},
    {id:'tools',name:'@deepseek-ai/dsh-tools'},
    {id:'executor',name:'@deepseek-ai/dsh-tool-executor-native'},
    {id:'subprocess',name:'@deepseek-ai/dsh-subprocess-local'},
    {id:'sandbox-policy',name:'@deepseek-ai/dsh-sandbox-policy',config:{workspaceRoot:workspace,mode:'workspace-write'}},
    {id:'gis-stat-pattern',name,config:{workspaceRoot:workspace,backendRoot:process.env.DSH_GIS_STAT_BACKEND_DIR,maxFeatures:64,
      datasets:[...Object.keys(oracle.fixtures).map(path=>dataset(path.slice(0,-5))),dataset('alias')]}},
  ]
  ctx.baseUrl=pathToFileURL(process.cwd()+'/').href
  await ctx.plugin(Loader)
  await ctx.plugin(PluginPackages)
  ctx.loader.builtins.include=Include
  const profile=resolve('cordis.test.yml')
  writeFileSync(profile,JSON.stringify(entries))
  await ctx.loader.create({name:'cordis:include',config:{path:pathToFileURL(profile).href}})
  await ctx.loader.await()
  await Promise.all([...ctx.loader.entries()].filter(item=>item.fiber).map(item=>item.fiber.await()))
  assert.deepEqual([...ctx.loader.entries()].filter(item=>item.options.name.startsWith('@deepseek-ai/dsh-gis-'))
    .map(item=>item.options.name),[name])
  const registered=ctx.tools.schemas()
  assert.deepEqual(registered.map(tool=>tool.name).sort(),[moranTool,weightsTool])
  report.schemas=registered
  const agent=(id,cwd)=>{
    const session=ctx.sessions.create(id,{meta:{cwd}})
    return {id:session.id,session,ctx}
  }
  const current=agent('stat-fixture',workspace)
  const unapproved=agent('outside-fixture',outside)
  const readOnly=agent('read-only',workspace)
  readOnly.session.append('sandbox/mode',{mode:'read-only'})
  const base={input_ref:'columbus',layer:'areas',id_field:'POLYID'}
  const analysis={...base,value_field:'CRIME',weights:{method:'queen',row_standardize:true},statistic:'moran_global',
    permutations:199,seed:71,multiple_testing:'none'}
  let id=0
  async function call(tool,params,who=current,signal=new AbortController().signal) {
    const reply=await ctx.tools.execute({agent:who,signal,calls:[
      {type:'tool-call',id:'stat-'+(++id),name:tool,arguments:JSON.stringify(params)},
    ]})
    assert.equal(reply.results.length,1)
    return reply.results[0].result
  }
  async function value(tool,params,who=current) {
    const result=await call(tool,params,who)
    assert.equal(result.isError,false,JSON.stringify(result))
    assert(result.value)
    assert.equal(result.value.qc,'PASS')
    return result.value
  }
  async function refuse(code,tool,params,who=current) {
    const result=await call(tool,params,who)
    assert.equal(result.isError,true,JSON.stringify(result))
    assert.equal(result.value,undefined)
    assert.match(JSON.stringify(result.content),new RegExp(code))
  }

  const queen=await value(weightsTool,{...base,method:'queen'},readOnly)
  const rook=await value(weightsTool,{...base,method:'rook',row_standardize:false})
  assert.equal(queen.weights.input_n,49)
  assert.equal(queen.source.crs,'EPSG:4326')
  assert.equal(rook.weights.input_n,49)
  assert.equal(queen.weights.islands,0)
  assert.equal(rook.weights.islands,0)
  assert(queen.weights.directed_edges>rook.weights.directed_edges)
  assert(queen.weights.symmetric_graph)
  assert(rook.weights.symmetric_weights)
  assert.equal(queen.source.sha256,oracle.fixtures['columbus.gpkg'])
  const expected=await value(moranTool,{...analysis,output_name:'columbus-moran.json'})
  assert.equal(expected.weights.sha256,queen.weights.sha256)
  assert.equal(expected.analysis.expected_I,-1/48)
  assert(expected.analysis.I>0 && expected.analysis.I<1)
  assert.equal(expected.analysis.p_value,(expected.analysis.extreme+1)/200)
  assert.equal(expected.analysis.seed,71)
  assert.equal(expected.analysis.alternative,'two_sided_abs_from_expected')
  assert.equal(expected.scientific_validation,'UNVERIFIED')
  assert.deepEqual((await value(moranTool,analysis)).analysis,expected.analysis)
  const rookMoran=await value(moranTool,{...analysis,weights:{method:'rook',row_standardize:false}})
  assert.equal(rookMoran.weights.sha256,rook.weights.sha256)
  const receipt=readFileSync(join(workspace,'columbus-moran.json'))
  assert.equal(sha(receipt),expected.receipt_sha256)
  const recorded=JSON.parse(receipt)
  assert.equal(recorded.run_id,expected.run_id)
  assert.deepEqual(recorded.analysis,expected.analysis)
  assert.equal(recorded.session_id,current.id)
  assert.equal(recorded.weights.effective_n,49)
  checks.push('real 49-neighborhood Columbus asset, Queen and Rook contiguity',
    'fixed-seed global Moran repeat and receipt readback','distinct graph and weight symmetry, study and source identity')

  const unregisteredCrs=await value(weightsTool,{...base,input_ref:'undefined-crs',method:'queen'})
  assert.equal(unregisteredCrs.source.crs,null)
  const gridInspect=await value(weightsTool,{...base,input_ref:'grid',method:'rook'})
  assert.equal(gridInspect.weights.directed_edges,8)
  assert.equal(gridInspect.weights.degree_min,2)
  assert.equal(gridInspect.weights.degree_max,2)
  const grid=await value(moranTool,{...analysis,input_ref:'grid',permutations:99})
  assert.equal(grid.weights.directed_edges,12)
  assert(Math.abs(grid.analysis.I+1/3)<1e-12)
  assert.equal(grid.analysis.p_value,1)
  const excluded=await value(moranTool,{...analysis,input_ref:'excluded',permutations:99})
  assert.equal(excluded.weights.input_n,6)
  assert.equal(excluded.weights.effective_n,4)
  assert.equal(excluded.weights.excluded_geometry,1)
  assert.equal(excluded.weights.excluded_value,1)
  assert.equal(excluded.weights.sha256,grid.weights.sha256)
  assert.deepEqual(excluded.analysis,grid.analysis)
  const isolated=await value(weightsTool,{...base,input_ref:'island',method:'queen'})
  assert.equal(isolated.weights.islands,1)
  assert.deepEqual(isolated.weights.island_sample,['5'])
  assert.equal(isolated.weights.components,2)
  await refuse('ISLANDS_PRESENT',moranTool,{...analysis,input_ref:'island'})
  await refuse('CONSTANT_FIELD',moranTool,{...analysis,input_ref:'constant'})
  await refuse('RESOURCE_LIMIT',weightsTool,{...base,input_ref:'budget',method:'queen'})
  await refuse('RESOURCE_LIMIT',moranTool,{...analysis,permutations:98})
  await refuse('INVALID_INPUT',weightsTool,{...base,input_ref:'duplicate',method:'queen'})
  await refuse('INVALID_INPUT',moranTool,{...analysis,input_ref:'invalid-storage'})
  await refuse('INVALID_INPUT',moranTool,{...analysis,value_field:'HOVAL'})
  await refuse('INVALID_INPUT',weightsTool,{...base,method:'queen',extra:true})
  await refuse('INVALID_INPUT',moranTool,{...analysis,output_name:'../external.json'})
  checks.push('independent four-polygon weights and permutation tie handling',
    'geometry and null exclusions before weight construction','islands, repeated IDs, nonnumeric storage, constant fields and budgets refused')

  await refuse('UNAUTHORIZED_DATASET',weightsTool,{...base,method:'rook'},unapproved)
  await refuse('UNAUTHORIZED_DATASET',weightsTool,{...base,input_ref:'alias',method:'rook'})
  await refuse('UNAUTHORIZED_DATASET',moranTool,{...analysis,output_name:'blocked.json'},readOnly)
  await refuse('OUTPUT_CONFLICT',moranTool,{...analysis,output_name:'columbus-moran.json'})
  const source=join(workspace,'columbus.gpkg')
  writeFileSync(source+'-wal','active journal')
  await refuse('INPUT_CHANGED',weightsTool,{...base,method:'rook'})
  unlinkSync(source+'-wal')
  assert.equal(sha(readFileSync(join(workspace,'columbus-moran.json'))),expected.receipt_sha256)
  checks.push('workspace and field authorization, active journal refusal, non-overwriting publication')

  const spawn=ctx.subprocess.spawn.bind(ctx.subprocess)
  const control=new AbortController()
  let exited
  ctx.subprocess.spawn=spec=>{
    const handle=spawn(spec)
    if (spec.argv[0].endsWith('/bwrap')) {
      exited=handle.waitForExit()
      control.abort()
    }
    return handle
  }
  const cancelled=await call(moranTool,{...analysis,output_name:'cancelled.json'},current,control.signal)
  assert(exited)
  assert.equal(cancelled.isError,true)
  assert(await exited)
  assert(!readdirSync(workspace).includes('cancelled.json'))
  ctx.subprocess.spawn=spawn
  assert.equal((await value(weightsTool,{...base,method:'queen'})).weights.sha256,queen.weights.sha256)
  for (const [file,expectedHash] of Object.entries(oracle.fixtures)) assert.equal(sha(readFileSync(join(workspace,file))),expectedHash)
  assert(readdirSync(tmpdir()).every(entry=>!entry.startsWith('gis-stat-pattern-')))
  assert(readdirSync(workspace).every(entry=>!entry.startsWith('.gis-stat-pattern-')))
  const own=[...ctx.loader.entries()].find(item=>item.options.name===name)
  await own.fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(),[])
  checks.push('worker cancellation drains before retry and leaves no receipt', 'input hashes and tool disposal')
  Object.assign(report,{status:'PASS',oracle,queen,rook,moran:expected,rookMoran,grid,gridInspect,excluded,isolated,
    nativeEntries:entries.map(entry=>entry.name)})
})
