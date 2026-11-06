/** Test-only process boot through an actual cordis.yml and packed artifact entry. */
import assert from 'node:assert/strict'
import { mkdtemp,writeFile,readFile,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join,dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { applyEntryPatches } from '@deepseek-ai/cordis-plugin-include'
const directory=await mkdtemp(join(tmpdir(),'geometry-composition-'))
let ctx
try {
 const root=join(directory,'workspace'),python=process.env.GEOMETRY_BACKEND_PYTHON
 execFileSync(python,['-I','-B',fileURLToPath(new URL('./fixture.py',import.meta.url)),root],{timeout:30000,stdio:'pipe'})
 const base=[
  {id:'prompt',name:import.meta.resolve('@deepseek-ai/dsh-system-prompt')},
  {id:'tools',name:import.meta.resolve('@deepseek-ai/dsh-tools')},
  {id:'native',name:import.meta.resolve('@deepseek-ai/dsh-tool-executor-native')},
  {id:'subprocess',name:import.meta.resolve('@deepseek-ai/dsh-subprocess-local')},
 ]
 const patch=loadOverlayPatches('geometry-bundle-test',fileURLToPath(new URL('../cordis.patch.yml',import.meta.url)))
 const inserted=applyEntryPatches(base,patch);assert.equal(inserted.find(row=>row.id==='gis-vector-geometry').disabled,true)
 const entries=applyEntryPatches(inserted,[{id:'gis-vector-geometry',disabled:false,config:{python,workspaceRoot:directory,maxFileBytes:16777216,maxOutputBytes:16777216,maxFields:128,maxFeatures:1000,maxVertices:100000,maxTotalVertices:200000,maxMemoryBytes:2147483648,timeoutMs:30000}}])
 const plugin=entries.find(row=>row.id==='gis-vector-geometry');assert.equal(plugin.name,'@deepseek-ai/dsh-gis-vector-geometry');plugin.name=import.meta.resolve(plugin.name)
 const config=join(directory,'cordis.yml');await writeFile(config,JSON.stringify(entries,null,2)+'\n')
 ctx=await boot('geometry-composition-test',config)
 assert.deepEqual(ctx.tools.schemas().map(s=>s.name).sort(),['vector.geometry.measure','vector.geometry.repair','vector.geometry.simplify'])
 const agent={id:'composition-session',session:{id:'composition-session',header:{cwd:root}}}
 const parameters={
  measure:{input:'polygon.gpkg',layer:'features',output:'measure.gpkg',measures:['area','length'],measurementMode:'planar_projected',unit:'metre',includePerFeature:true},
  simplify:{input:'wiggle.gpkg',layer:'features',output:'simplify.gpkg',tolerance:.2,unit:'metre',preserveTopology:true},
  repair:{input:'bowtie.gpkg',layer:'features',output:'repair.gpkg',method:'make_valid',onTypeChange:'preserve_multi'},
 }
 const receipts=[]
 for(const [operation,args] of Object.entries(parameters)){
  const batch=await ctx.tools.execute({calls:[{type:'tool-call',id:'composition-'+operation,name:'vector.geometry.'+operation,arguments:JSON.stringify(args)}],signal:new AbortController().signal,agent})
  const r=batch.results[0].result;assert.equal(r.isError,false,JSON.stringify(r));assert.equal(r.value.qc.readbackPassed,true)
  assert.equal(r.value.output.sha256,createHash('sha256').update(await readFile(join(root,args.output))).digest('hex'));receipts.push(r.value)
 }
 assert.equal(receipts[0].report.totals.area_m2,116);assert.equal(receipts[1].report.perFeature[0].afterVertices,2);assert.equal(receipts[2].report.repaired,1)
 if(process.env.GEOMETRY_EVIDENCE)await writeFile(join(process.env.GEOMETRY_EVIDENCE,'composition-receipts.json'),JSON.stringify({kind:'test-only Loader cordis.yml process, packed artifact',receipts},null,2)+'\n')
 await ctx.fiber.dispose();assert.equal(ctx.get('tools'),undefined)
 console.log('Loader cordis.yml packed-artifact composition: three native calls and disposal verified')
} finally {
 await ctx?.fiber.dispose();await rm(directory,{recursive:true,force:true})
}
