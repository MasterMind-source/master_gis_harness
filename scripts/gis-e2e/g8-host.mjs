/** Exercise operator services with signed local packs. Only plain measurements go to Messages. */
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdirSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Catalog from '@deepseek-ai/dsh-gis-plugin-catalog'
import Manifest from '@deepseek-ai/dsh-gis-bundle-manifest'
import {compileProfiles} from '../../packages/gis/bundle-manifest/compile.mjs'
import catalogDirectory from '../../packages/gis/plugin-catalog/src/catalog.generated.ts'
import {nativeHost} from '../gis-data-contracts/native-host.mjs'
import {isolateLiveHost,liveEvidenceRoot} from './live-host.mjs'
import {clean} from './verify.mjs'

export const sha = data => createHash('sha256').update(data).digest('hex')
export function save(file,value) {
  const text = JSON.stringify(value,null,2)+'\n'
  assert(clean(text,[]))
  writeFileSync(file,text,{mode:0o600})
}

export async function conversation(root,run,openHost=isolateLiveHost(),flags=[]) {
  const host = await openHost(root,'','activation','deepseek-flash',flags)
  const transcript = []
  try {
    save(join(root,'auth.json'),host.auth)
    await run(async body=>{
      assert(clean(JSON.stringify(body),[]))
      const data = await host.send({...body,max_tokens:4096,temperature:0,thinking:{type:'disabled'}})
      transcript.push({body:structuredClone(body),data})
      save(join(root,'conversation.json'),transcript)
      return data
    })
  } finally {
    await host.close()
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

/**
 * @param root - Fresh private evidence path.
 * @param directory - Signed test packs directory.
 * @param flags - Launcher flags supplied by the operator.
 * @param openHost - Serial launcher shared by switching and the facts conversation.
 * @returns Completion of pack switching and the facts check.
 */
export async function switchPacks(root,directory,flags,openHost=isolateLiveHost()) {
  mkdirSync(root,{mode:0o700})
  const host = await openHost(root,directory,'switch','deepseek-flash',flags)
  const after = []
  const stages = []
  try {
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
      const overlay = await host.send({action,pack})
      const selected = JSON.parse(execFileSync(process.execPath,['packages/gis/bundle-manifest/compile.mjs','--compose',pack],{env:{PATH:process.env.PATH}}))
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
      const {auth,port} = await host.send({action:'start',pack})
      stages.push({pack,action,selected,check,denied,auth,port,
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
      await host.close()
    }
  }
  const facts = {catalog:catalogDirectory.entries.length,vectorPlugins:stages[0].selected.plugins.length,mapPlugins:stages[1].selected.plugins.length}
  await conversation(root,async send=>save(join(root,'facts.json'),await repeatFacts(send,facts)),openHost,flags)
}

if (import.meta.main) await switchPacks(liveEvidenceRoot(),process.env.GIS_TEST_PACKS || '',process.argv.slice(2))
