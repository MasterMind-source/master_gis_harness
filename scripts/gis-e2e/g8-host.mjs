/** Exercise operator services with signed local packs. Only plain measurements go to Messages. */
import assert from 'node:assert/strict'
import {execFileSync,fork} from 'node:child_process'
import {once} from 'node:events'
import {createHash} from 'node:crypto'
import {mkdirSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Catalog from '@deepseek-ai/dsh-gis-plugin-catalog'
import Manifest from '@deepseek-ai/dsh-gis-bundle-manifest'
import {compileProfiles} from '../../packages/gis/bundle-manifest/compile.mjs'
import catalogDirectory from '../../packages/gis/plugin-catalog/src/catalog.generated.ts'
import {nativeHost} from '../gis-data-contracts/native-host.mjs'
import {prepareTestRelease} from './live-host.mjs'
import {clean} from './verify.mjs'

export const sha = data => createHash('sha256').update(data).digest('hex')
export function save(file,value) {
  const text = JSON.stringify(value,null,2)+'\n'
  assert(clean(text,[]))
  writeFileSync(file,text,{mode:0o600})
}

export async function conversation(root,run) {
  const {PATH,HOME,GIS_TEST_PACKS} = process.env
  const child = fork(new URL('./live-host.mjs',import.meta.url),[root,GIS_TEST_PACKS,'activation','deepseek-flash'],
    {env:{PATH,HOME},execArgv:[],stdio:['ignore','ignore','ignore','ipc']})
  const exit = once(child,'exit')
  async function receive() {
    const [reply] = await Promise.race([once(child,'message'),exit])
    assert(reply?.data,'Messages host failed')
    return reply.data
  }
  const transcript = []
  try {
    save(join(root,'auth.json'),await receive())
    await run(async body=>{
      assert(clean(JSON.stringify(body),[]))
      const reply = receive()
      child.send({body:{...body,max_tokens:4096,temperature:0,thinking:{type:'disabled'}}})
      const data = await reply
      transcript.push({body:structuredClone(body),data})
      save(join(root,'conversation.json'),transcript)
      return data
    })
  } finally {
    if (child.connected) child.send({close:true})
    assert.deepEqual(await exit,[0,null])
  }
}

export async function repeatFacts(send,facts,messages=[]) {
  const data = await send({messages:[...messages,{role:'user',content:'Return only this JSON object, unchanged, without extra claims. '+JSON.stringify(facts)}]})
  assert.equal(data.stop_reason,'end_turn')
  assert.equal(data.content.length,1)
  const observed = JSON.parse(data.content[0].text)
  assert.deepEqual(observed,facts)
  return {requestId:data.requestId,facts,observed,zeroDeviation:true}
}

async function switchPacks(root,directory) {
  mkdirSync(root,{mode:0o700})
  const release = await prepareTestRelease(resolve(import.meta.dirname,'../..'), directory)
  let app
  const id = 'switch'
  const after = []
  const stages = []
  try {
    save(join(root,'policy.json'),{directory:release.directory,
      concurrency:1,rates:{'deepseek-flash':{context:1048576,input:1,output:2}}})
    app = await release.testLauncher(root,true)
    const inherited = new Set(['gis-data-preview', ...compileProfiles()['gis-core'].patch
      .flatMap(row=>row.insert ?? []).map(row=>row.id)])
    const ctx = await nativeHost({after:fn=>after.push(fn)},root)
    ctx.baseUrl = pathToFileURL(process.cwd()+'/').href
    await ctx.plugin(Loader)
    await ctx.plugin(Catalog)
    await ctx.plugin(Manifest)
    const catalog = ctx.gisPluginCatalog
    const one = await catalog.listCatalog({limit:100})
    const two = await catalog.listCatalog({limit:100,cursor:one.nextCursor})
    const all = [...one.items,...two.items]
    assert.equal(all.length,catalogDirectory.entries.length)
    const aggregate = await catalog.runtimeAggregate({},{})
    assert.equal(aggregate.sources.catalog.value.length,all.length)
    save(join(root,'catalog.json'),aggregate)
    for (const pack of ['gis-pack-vector-data', 'gis-pack-cartography-pro', 'gis-pack-cartography', 'gis-pack-qgis']) {
      const action = stages.length?'update':'create'
      await app.dispatch({action,id,mode:'native',packs:[pack]})
      const overlay = await app.dispatch({action:'verify',id})
      const selected = JSON.parse(execFileSync(process.execPath,['packages/gis/bundle-manifest/compile.mjs','--compose',pack]))
      const entries = []
      for (const key of selected.plugins) {
        const entry = await catalog.getCatalogEntry(key)
        assert.equal(entry.id,key)
        entries.push(entry)
      }
      assert.deepEqual(entries.flatMap(e=>e.tools.map(t=>t.name)).sort(),selected.tools.toSorted())
      const manifest = {schema_id:'gis-harness/bundle',schema_version:'1.0',id:pack,version:'1.0.0',name:pack,
        includes_plugins:selected.plugins,optional_plugins:[],includes_skills:[],includes_pipeline_templates:[],
        optional_mcp_connectors:selected.mcpConnectors,activation:{mode:'explicit',scope:'profile'},status:'REVIEWED_METADATA'}
      const readAt = new Date().toISOString()
      const sources = [{ type: 'plugin', revision: one.snapshotId, coverage: 'complete', readAt }]
      if (selected.mcpConnectors.length) sources.push({ type: 'mcp', revision: overlay.digest, coverage: 'complete', readAt })
      const inventory = {schemaVersion:1,sources,
        members:[
          ...all.filter(e=>e.packageName).map(e=>({type:'plugin',id:e.id,state:'available'})),
          ...selected.mcpConnectors.map(id => ({ type: 'mcp', id, state: 'available' })),
        ]}
      const preflight = (doc)=>ctx.gisBundleManifest.validateBundle(doc,inventory,AbortSignal.timeout(5000))
      const check = await preflight(manifest)
      assert.equal(check.status,'ready')
      const denied = await preflight({...manifest,includes_plugins:[...selected.plugins,'gis-no-such-plugin']})
      assert.equal(denied.status,'blocked')
      for (const plugin of selected.plugins.filter(p=>!inherited.has(p))) {
        assert(overlay.patch.includes(plugin),plugin)
      }
      const ready = await app.dispatch({action:'start',id})
      const auth = await fetch(ready.url+'/?token='+encodeURIComponent(ready.token),{redirect:'manual'})
      assert.equal(auth.status,303)
      await auth.body?.cancel()
      await assert.rejects(app.dispatch({action:'update',id,mode:'native',packs:[pack]}),/INSTANCE_BUSY/)
      await app.dispatch({action:'stop',id})
      await assert.rejects(fetch(ready.url,{signal:AbortSignal.timeout(2000)}))
      stages.push({pack,action,selected,check,denied,auth:auth.status,port:Number(new URL(ready.url).port),
        release:overlay.digest,patch:sha(overlay.patch)})
      save(join(root,'stages.json'),stages)
    }
    assert.notEqual(stages[0].patch,stages[1].patch)
    assert.equal(stages[1].patch, stages[2].patch)
    assert.deepEqual(stages[1].selected, stages[2].selected)
    assert.ok(stages.every(stage => stage.release === stages[0].release))
    assert(stages[0].selected.plugins.includes('gis-vector-overlay') && !stages[1].selected.plugins.includes('gis-vector-overlay'))
    assert(stages[1].selected.plugins.includes('gis-map-production') && !stages[0].selected.plugins.includes('gis-map-production'))
    assert.deepEqual(stages[3].selected.mcpConnectors, ['mcp-qgis-desktop'])
    assert.ok(stages[3].selected.plugins.includes('gis-ext-qgis-processing'))
    assert.equal(stages[1].selected.plugins.includes('gis-ext-qgis-processing'), false)
  } finally {
    try {
      for (const fn of after.reverse()) await fn()
    } finally {
      await app?.close()
      release.cleanup()
    }
  }
  const facts = {catalog:catalogDirectory.entries.length,vectorPlugins:stages[0].selected.plugins.length,mapPlugins:stages[1].selected.plugins.length}
  await conversation(root,async send=>save(join(root,'facts.json'),await repeatFacts(send,facts)))
}

if (import.meta.main) await switchPacks(resolve(process.env.GIS_E2E_EVIDENCE),resolve(process.env.GIS_TEST_PACKS))
