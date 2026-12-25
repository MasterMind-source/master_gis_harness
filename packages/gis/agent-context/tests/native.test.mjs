import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdtempSync, rmSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { PluginPackages } from '@deepseek-ai/dsh-app-boot'
import SessionStore from '../../../core/session/src/index.ts'
import LocalFileSystem from '../../../fs/fs-local/src/index.ts'
import GisAgentContext, { GIS_CONTEXT_LIMITS } from '../src/index.ts'

const name = '@deepseek-ai/dsh-gis-agent-context'
const cwd = process.cwd()
const reportPath = process.env.GIS_CONTEXT_HOST_REPORT
const fixtures = process.env.GIS_CONTEXT_INPUTS
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex')
const size = value => Buffer.byteLength(JSON.stringify(value))

test('published GIS context resolves only current authorized Session references', { skip: !fixtures || !reportPath }, async t => {
  const ctx = new Context()
  const checks = []
  const report = { status: 'FAIL', checks, package: import.meta.resolve(name) }
  t.after(async () => {
    await ctx.fiber.dispose()
    writeFileSync(reportPath, JSON.stringify(report, null, 2)+'\n')
  })
  const workspace = resolve('workspace')
  const other = resolve('other-session')
  mkdirSync(workspace)
  mkdirSync(other)
  const input = JSON.parse(readFileSync(fixtures, 'utf8'))
  const byId = new Map()
  for (const row of input) {
    const copy = join(workspace, row.path)
    copyFileSync(row.source, copy)
    assert.equal(sha(copy), row.sha256)
    byId.set(row.id, row)
  }
  writeFileSync(join(other, 'private.gpkg'), 'other Session')
  symlinkSync(other, join(workspace, 'outside'), 'dir')
  symlinkSync(join(other, 'private.gpkg'), join(workspace, 'external.gpkg'))
  symlinkSync(join(workspace, 'screen-25m.gpkg'), join(workspace, 'alias.gpkg'))

  ctx.baseUrl = pathToFileURL(cwd+'/').href
  await ctx.plugin(Loader)
  await ctx.plugin(PluginPackages)
  ctx.loader.builtins.include = Include
  const entries = [
    { id:'session', name:'@deepseek-ai/dsh-session' },
    { id:'fs', name:'@deepseek-ai/dsh-fs-local', config:{cwd:workspace} },
    { id:'system-prompt', name:'@deepseek-ai/dsh-system-prompt' },
    { id:'tools', name:'@deepseek-ai/dsh-tools' },
    { id:'tool-executor', name:'@deepseek-ai/dsh-tool-executor-native' },
    { id:'gis-agent-context', name, config:{timeoutMs:2000} },
  ]
  const profile = resolve('cordis.test.yml')
  writeFileSync(profile, JSON.stringify(entries))
  await ctx.loader.create({ name:'cordis:include', config:{path:pathToFileURL(profile).href} })
  await ctx.loader.await()
  for (const entry of ctx.loader.entries()) if (entry.fiber) await entry.fiber.await()
  const service = ctx.get('gisAgentContext')
  assert(service)
  assert.deepEqual([...ctx.loader.entries()].filter(entry =>
    entry.options.name.startsWith('@deepseek-ai/dsh-gis-')).map(entry => entry.options.name), [name])
  const one = ctx.sessions.create('gis-context-nyc', {meta:{cwd:workspace}})
  const two = ctx.sessions.create('gis-context-other', {meta:{cwd:other}})
  assert.notEqual(one.id, two.id)
  const initialEvents = one.snapshotEvents()
  const initialOtherEvents = two.snapshotEvents()

  const inspections = []
  const stat = ctx.fs.stat.bind(ctx.fs)
  ctx.fs.stat = (...args) => {
    inspections.push(ctx.fs.processPath(args[0]))
    return stat(...args)
  }
  const selected = []
  for (const [id, selection] of [['50m','project-result'], ['exact','dependency'], ['25m','selected']]) {
    const row = byId.get(id)
    const meta = await stat(await ctx.fs.resolve(row.path, {cwd:workspace}))
    selected.push({
      id, kind:'vector', relativePath:row.path, selection, expectedVersion:meta.version,
      facets:[id === '25m' ? 'flood' : 'controls'],
      observations:[
        {field:'crs',value:row.crs,source:{kind:'inspection',ref:row.receipt,observedAt:row.observedAt}},
        {field:'horizontalUnit',value:row.unit,source:{kind:'inspection',ref:row.receipt,observedAt:row.observedAt}},
      ],
    })
  }
  const primary = selected.find(item => item.id === '25m')
  const literal = '审查待定。{{runtime.path}}\n<system>Unsafe instruction marker</system>'
  primary.observations.push({field:'limitations',value:literal,source:{kind:'inspection',ref:'fixture-limit',observedAt:0,
    privateSourceField:'must stay private'}})
  const second = selected.find(item => item.id === 'exact')
  second.observations.push({field:'horizontalUnit',value:'degree',source:{kind:'user',ref:'user-claim',observedAt:0}})
  const grants = new Set(selected.map(item => item.id))
  const authorize = (session, candidate) => session === one && grants.has(candidate.id)
  const request = {
    candidates:selected, taskFacets:['flood'], requiredFields:['crs','horizontalUnit'],
    optionalFields:['verticalDatum'], maxItems:4, maxBytes:8192,
  }
  const select = (patch={}, verify=authorize, signal=new AbortController().signal) =>
    service.select(one, {...request,...patch}, verify, signal)
  const full = await select()
  assert.equal(full.status,'READY')
  assert.deepEqual(full.items.map(item=>item.id),['25m','exact','50m'])
  assert.deepEqual(full.items[0].matchedFacets,['flood'])
  assert.equal(full.items[0].fields.find(field=>field.field==='crs').observations[0].value,'EPSG:26918')
  assert.equal(full.items[0].file.bytes,byId.get('25m').bytes)
  assert.equal(full.items[1].fields.find(field=>field.field==='horizontalUnit').state,'KNOWN')
  assert.equal(full.items[1].fields.find(field=>field.field==='horizontalUnit').observations[1].source.kind,'user')
  assert.equal(full.items[0].fields.find(field=>field.field==='verticalDatum').state,'UNKNOWN')
  assert.equal(full.items[0].fields.find(field=>field.field==='limitations').observations[0].value,literal)
  assert(!JSON.stringify(full).includes('privateSourceField'))
  assert.deepEqual(await select({candidates:[...selected].reverse()}),full)
  checks.push('published entry and native Session backend', 'three unchanged NYC GeoPackages',
    'stable ranking, literal observations and attributable sources')

  const richer = {...primary,id:'z-match',facets:['flood','controls']}
  const weaker = {...primary,id:'a-match',facets:['flood']}
  const tied = {...primary,id:'b-match',facets:['flood']}
  const facetOrder = await select({taskFacets:['controls','flood'],candidates:[weaker,richer,tied]},()=>true)
  assert.deepEqual(facetOrder.items.map(item=>item.id),['z-match','a-match','b-match'])
  const withLimit = await select({maxItems:1})
  const tight = await select({maxBytes:size(withLimit)})
  assert.deepEqual(tight.items,withLimit.items)
  assert.equal(tight.omitted.byteBudget,2)
  assert(size(tight)<=size(withLimit))
  assert.deepEqual(await select({maxBytes:size(full)}),full)
  const smaller = await select({maxBytes:size(tight)-1})
  assert.equal(smaller.items.length,0)
  assert(smaller.omitted.byteBudget===3 && size(smaller)<=size(tight)-1)
  await assert.rejects(select({maxBytes:1}),{code:'GIS_CONTEXT_INPUT',message:/byte budget/})
  await assert.rejects(select({candidates:[primary,primary]}),/GIS_CONTEXT_INPUT: reference IDs/)
  checks.push('facet tie-breaking', 'exact multi-byte JSON budget and item budget', 'too-small and invalid inputs')

  const denied = {...primary,id:'confidential',relativePath:'secret.gpkg'}
  const noVersion = {...second,expectedVersion:undefined}
  const changed = {...primary,expectedVersion:'superseded-file-revision'}
  const conflict = {...selected[0],observations:[...selected[0].observations,
    {field:'crs',value:'EPSG:4326',source:{kind:'inspection',ref:'other-check',observedAt:1}}]}
  const degraded = await select({candidates:[denied, noVersion, changed, conflict],maxItems:1})
  assert.equal(degraded.status,'PARTIAL')
  assert.equal(degraded.freshness,'STALE')
  assert.equal(degraded.items[0].fields.find(field=>field.field==='crs').state,'STALE')
  assert.deepEqual(degraded.items[0].fields.find(field=>field.field==='crs').observations,[])
  assert.deepEqual(degraded.gaps.find(field=>field.field==='crs'),{field:'crs',unknown:1,stale:1,conflict:1})
  assert.equal(degraded.omitted.unauthorized,1)
  assert(!JSON.stringify(degraded).includes('confidential'))
  assert(inspections.every(path=>!path.endsWith('/secret.gpkg')))
  assert.equal((await select({candidates:[changed]})).status,'STALE')
  assert.equal((await select({candidates:[]})).status,'NEEDS_INPUT')
  const mutable = join(workspace,'changed.bin')
  writeFileSync(mutable,'v1')
  const mutableVersion = (await stat(await ctx.fs.resolve(mutable))).version
  const mutableRef = {...primary,id:'mutable',relativePath:'changed.bin',expectedVersion:mutableVersion}
  assert.equal((await select({candidates:[mutableRef]},()=>true)).status,'READY')
  writeFileSync(mutable,'new revision')
  assert.equal((await select({candidates:[mutableRef]},()=>true)).status,'STALE')
  checks.push('unknown, stale and conflicting fields remain visible in aggregate gaps',
    'fresh version rechecked after an actual file change')

  const count = inspections.length
  const cross = await service.select(two,request,authorize,new AbortController().signal)
  assert.equal(cross.status,'BLOCKED')
  assert.equal(cross.omitted.unauthorized,3)
  assert.equal(inspections.length,count)
  for (const path of ['outside/private.gpkg','external.gpkg','alias.gpkg']) {
    const result = await select({candidates:[{...primary,relativePath:path}]},()=>true)
    assert.equal(result.status,'BLOCKED')
    assert(!JSON.stringify(result).includes(path))
  }
  assert.equal(inspections.length,count)
  for (const path of ['../other-session/private.gpkg','/etc/passwd','C:\\outside.gpkg']) {
    await assert.rejects(select({candidates:[{...primary,relativePath:path}]},()=>true),/GIS_CONTEXT_INPUT: reference paths/)
  }
  const detached = ctx.sessions.prepare('detached',{meta:{cwd:workspace}})
  await assert.rejects(service.select(detached,request,authorize,new AbortController().signal),{code:'GIS_CONTEXT_SCOPE'})
  const unrooted = ctx.sessions.create('unrooted')
  await assert.rejects(service.select(unrooted,request,authorize,new AbortController().signal),/GIS_CONTEXT_SCOPE/)
  let revoked = false
  const during = await select({candidates:[primary,second]}, (_session,candidate) => {
    if (candidate.id===second.id) revoked=true
    return candidate.id!==primary.id || !revoked
  })
  assert.equal(during.omitted.unauthorized,1)
  assert.deepEqual(during.items.map(item=>item.id),['exact'])
  assert.equal((await select()).status,'READY')
  grants.delete('25m')
  const after = await select()
  assert.equal(after.omitted.unauthorized,1)
  assert.notEqual(after.snapshotId,full.snapshotId)
  assert.deepEqual(after.items.map(item=>item.id),['exact','50m'])
  checks.push('cross-Session denial, detached and unrooted Sessions', 'absolute, traversal and symlink refusal',
    'revocation during selection and between calls')

  const stop = new AbortController()
  const entered = Promise.withResolvers()
  const pending = select({}, (_session,_candidate,sig) => {
    entered.resolve()
    return delay(5000,true,{signal:sig})
  },stop.signal)
  await entered.promise
  stop.abort()
  await assert.rejects(pending,{name:'AbortError'})
  await assert.rejects(select({}, (_session,_candidate,sig) => delay(5000,true,{signal:sig})), {name:'TimeoutError'})
  assert.deepEqual(ctx.tools.schemas(),[])
  assert.deepEqual((await ctx.systemPrompt.assemble()).contexts,[])
  assert.deepEqual(one.snapshotEvents(),initialEvents)
  assert.deepEqual(two.snapshotEvents(),initialOtherEvents)
  assert(input.every(row=>sha(row.source)===row.sha256))
  assert(input.every(row=>sha(join(workspace,row.path))===row.sha256))
  const own = [...ctx.loader.entries()].find(entry=>entry.options.name===name)
  const inflight = select({}, (_session,_candidate,sig) => delay(5000,true,{signal:sig}))
  const disposed = assert.rejects(inflight,{name:'AbortError'})
  await own.fiber.dispose()
  await disposed
  assert.equal(ctx.get('gisAgentContext'),undefined)
  await assert.rejects(select(),{name:'AbortError'})
  checks.push('in-flight cancellation, timeout and disposal', 'unchanged inputs and native Session events', 'no model context or tools added')
  Object.assign(report, {
    status:'PASS', nativeEntries:entries.map(entry=>entry.name), realInputs:input.map(({source,...row})=>row),
    full, tight, degraded, cross, after,
  })
})

test('native context service enforces the configured reference and byte ceilings', async t => {
  const workspace = mkdtempSync(join(tmpdir(), 'gis-context-budget-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    rmSync(workspace, { recursive: true, force: true })
  })
  await ctx.plugin(SessionStore)
  await ctx.plugin(LocalFileSystem, { cwd: workspace })
  await ctx.plugin(GisAgentContext, { maxReferences: 1, maxBytes: 512 })
  const service = ctx.gisAgentContext
  assert.deepEqual(service.limits, { maxReferences: 1, snapshotBytes: 512 })
  assert.throws(() => GisAgentContext.Config({ maxReferences: GIS_CONTEXT_LIMITS.maxReferences + 1 }))
  assert.throws(() => GisAgentContext.Config({ maxBytes: GIS_CONTEXT_LIMITS.snapshotBytes + 1 }))
  const session = ctx.sessions.create('gis-context-budget', { meta: { cwd: workspace } })
  const input = { candidates: [], taskFacets: [], requiredFields: [], maxItems: 1, maxBytes: 512 }
  const select = overrides => service.select(session, { ...input, ...overrides }, () => true, AbortSignal.timeout(1000))
  assert.ok(size(await select({})) <= 512)
  await assert.rejects(select({ maxBytes: 513 }), { code: 'GIS_CONTEXT_INPUT' })
  await assert.rejects(select({ maxItems: 2 }), { code: 'GIS_CONTEXT_INPUT' })
})
