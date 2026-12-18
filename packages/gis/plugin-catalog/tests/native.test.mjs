/** Published catalog exercised through a real Cordis profile in a separate Node process. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { PluginPackages } from '@deepseek-ai/dsh-app-boot'
import { createScope } from '@deepseek-ai/dsh-scope'
import { defineTool } from '@deepseek-ai/dsh-tools'
import catalog from '../src/catalog.generated.ts'

const root = process.cwd()
const catalogName = '@deepseek-ai/dsh-gis-plugin-catalog'
const photoName = '@deepseek-ai/dsh-gis-photo-camera'
const photoTool = 'photo.camera.inspect'
const executable = '/usr/bin/exiftool'
const checks = []
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

test('packaged catalog is independent, paginated, current and scoped', async t => {
  const ctx = new Context()
  let report = { status: 'FAIL', checks }
  t.after(async () => {
    await ctx.fiber.dispose()
    writeFileSync(process.env.GIS_CATALOG_HOST_REPORT, JSON.stringify(report, null, 2)+'\n')
  })
  ctx.baseUrl = pathToFileURL(root+'/').href
  await ctx.plugin(Loader)
  await ctx.plugin(PluginPackages)
  ctx.loader.builtins.include = Include
  const native = ['session','session-projection','system-prompt','tools','subprocess-local','sandbox-policy']
  const entries = native.map(id => ({id,name:'@deepseek-ai/dsh-'+id,
    ...(id === 'sandbox-policy' ? {config:{workspaceRoot:root,mode:'read-only'}} : {}),
  }))
  entries.push({ id:'gis-plugin-catalog', name:catalogName })
  const profile = resolve('cordis.test.yml')
  writeFileSync(profile, JSON.stringify(entries))
  await ctx.loader.create({ name:'cordis:include', config:{path:pathToFileURL(profile).href} })
  await ctx.loader.await()
  for (const entry of ctx.loader.entries()) if (entry.fiber) await entry.fiber.await()

  const service = ctx.get('gisPluginCatalog')
  assert(service)
  assert(![...ctx.loader.entries()].some(entry=>entry.options.name.startsWith('@deepseek-ai/dsh-gis-') && entry.options.name!==catalogName))
  const session = ctx.sessions.create('catalog-fixture', {meta:{cwd:root}})
  const initialEvents = session.snapshotEvents()
  assert.deepEqual(ctx.tools.schemas(),[])
  const first = await service.listCatalog({limit:100})
  assert.equal(first.sourceStatus.runtime, 'fresh')
  assert.equal(first.source.registrySha256, catalog.registrySha256)
  const rows = [...first.items]
  let page = first
  while (page.nextCursor) {
    page = await service.listCatalog({limit:100,cursor:page.nextCursor})
    assert.equal(first.snapshotId,page.snapshotId)
    assert(page.items.length && rows.length < catalog.entries.length)
    rows.push(...page.items)
  }
  const ids = rows.map(row=>row.id)
  assert(ids.length > 0)
  assert.equal(new Set(ids).size,ids.length)
  assert.deepEqual(ids,catalog.entries.map(row=>row.id).sort())
  assert.deepEqual(rows.map(row=>[row.id,row.packageName,row.tools.map(tool=>tool.name)]),
    catalog.entries.map(row=>[row.id,row.packageName,row.tools]))
  for (const [id, tool] of [
    ['gis-vector-geometry', 'vector.buffer'],
    ['gis-rs-spectral', 'raster.spectral_index'],
    ['gis-3d-conversion', 'three_d.convert_surface'],
    ['gis-3d-web', 'three_d.web.prepare_viewer'],
  ]) {
    const row = rows.find(row => row.id === id)
    assert.ok(row?.tools.some(entry => entry.name === tool), tool)
  }
  assert.equal((await service.getCatalogEntry('gis-plugin-catalog')).runtime.loader,'active')
  assert.equal((await service.getCatalogEntry('gis-plugin-catalog')).runtime.packageResolution,'resolvable')
  assert.equal((await service.getCatalogEntry('gis-agent-planning')).runtime.loader,'unconfigured')
  assert.equal((await service.listCatalog({text:'插件目录'})).items[0]?.id,'gis-plugin-catalog')
  assert((await service.listCatalog({primaryClass:'II'})).items.every(row=>row.primaryClass==='II'))
  assert((await service.listCatalog({designStatus:'RESERVED'})).items.every(row=>row.designStatus==='RESERVED'))
  assert.deepEqual((await service.listCatalog({text:'Does not match any GIS design'})).items,[])
  for (const row of rows) for (const tool of row.tools) assert.equal(tool.visibility,'hidden')
  await assert.rejects(service.listCatalog({limit:101}),{message:'INVALID_QUERY'})
  await assert.rejects(service.listCatalog({category:null}),{message:'INVALID_QUERY'})
  await assert.rejects(service.getCatalogEntry('../outside'),{message:'INVALID_ID'})
  await assert.rejects(service.getCatalogEntry('gis-not-present'),{message:'NOT_FOUND'})
  await assert.rejects(service.listCatalog({limit:100,cursor:first.nextCursor+'x'}),{message:'STALE_CURSOR'})
  await assert.rejects(service.listCatalog({limit:100,text:'different',cursor:first.nextCursor}),{message:'STALE_CURSOR'})
  await assert.rejects(service.listCatalog({}, {signal:AbortSignal.abort()}),{message:'CANCELLED'})
  assert.deepEqual(ctx.tools.schemas(),[])
  assert.deepEqual(session.snapshotEvents(),initialEvents)
  checks.push('standalone native profile', `${ids.length} stable canonical IDs`, 'query filters and exact lookup',
    'cursor and invalid-input refusal', 'cancellation', 'no tool or Session changes')

  if (process.env.GIS_CATALOG_PHOTO_FIXTURE === '1') {
    const id = await ctx.loader.create({ id:'photo-fixture', name:photoName, disabled:true, config:{
      workspaceRoot:root, python:'/usr/bin/python3.14', bubblewrap:'/usr/bin/bwrap', executable, backendVersion:'13.50',
      executableSha256:digest(readFileSync(executable)),
    } })
    await ctx.loader.await()
    assert.equal((await service.getCatalogEntry('gis-photo-camera')).runtime.loader,'disabled')
    const disabled = await service.listCatalog({text:'gis-photo-camera'})
    assert.equal(disabled.items[0].runtime.packageResolution,'resolvable')
    await ctx.loader.update(id,{disabled:false})
    await ctx.loader.await()
    const photoEntry = ctx.loader.resolve(id)
    assert(photoEntry.fiber, 'The resolved camera package did not activate through the Loader')
    await photoEntry.fiber.await()
    const active = await service.getCatalogEntry('gis-photo-camera')
    assert.equal(active.runtime.loader,'active')
    assert.deepEqual(active.tools,[{name:photoTool,visibility:'visible'}])
    assert.notEqual((await service.listCatalog({text:'gis-photo-camera'})).snapshotId,disabled.snapshotId)
    await assert.rejects(service.listCatalog({limit:100,cursor:first.nextCursor}),{message:'STALE_CURSOR'})
    const key = {}
    let scope
    await ctx.plugin(Object.assign(inner => { scope = createScope(inner, key) }, {inject:['tools']}))
    assert(scope)
    t.after(() => scope.dispose())
    const restore = scope.ctx.tools.restrict({deny:[photoTool]})
    assert.deepEqual((await service.getCatalogEntry('gis-photo-camera',{scope:key})).tools,[{name:photoTool,visibility:'hidden'}])
    restore()
    const disposeShadow = scope.ctx.tools.register(defineTool({
      name:photoTool,description:'Scoped test shadow.',parameters:{},
      output:{schema:{type:'string'},render:(_input,value)=>[{type:'text',text:value}]},
      execute:async()=> 'Scoped test shadow',
    }))
    assert.deepEqual((await service.getCatalogEntry('gis-photo-camera',{scope:key})).tools,[{name:photoTool,visibility:'unknown'}])
    disposeShadow()
    await ctx.loader.update(id,{disabled:true})
    assert.deepEqual(ctx.tools.schemas(),[])
    assert.equal((await service.getCatalogEntry('gis-photo-camera')).runtime.loader,'disabled')
    assert.deepEqual(session.snapshotEvents(),initialEvents)
    checks.push('separate packaged camera activation', 'stale runtime cursor', 'scope restrictions',
      'same-name scoped shadow is not attributed', 'tool disposal')
  }
  const ownEntry = [...ctx.loader.entries()].find(entry=>entry.options.name===catalogName)
  await ownEntry.fiber.dispose()
  assert.equal(ctx.get('gisPluginCatalog'),undefined)
  await assert.rejects(service.listCatalog(),{message:'CANCELLED'})
  checks.push('catalog disposal')
  report = {
    status:'PASS', checks, package:import.meta.resolve(catalogName), source:first.source,
    ids, mappedTools:rows.reduce((sum, row)=>sum+row.tools.length,0),
    photoFixture:process.env.GIS_CATALOG_PHOTO_FIXTURE === '1',
  }
})
