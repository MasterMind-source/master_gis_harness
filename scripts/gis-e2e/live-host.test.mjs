/** Linux-only live launch, cache and release checks with no provider traffic. */
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {generateKeyPairSync, randomUUID} from 'node:crypto'
import {chmod, link, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile} from 'node:fs/promises'
import {homedir, tmpdir} from 'node:os'
import {join, sep} from 'node:path'
import test from 'node:test'
import {launcherPatch} from '../../packages/gis/bundle-manifest/compile.mjs'
import {compilePacks, compose} from '../../packages/gis/bundle-manifest/packs.mjs'
import profiles from '../../packages/gis/bundle-manifest/profiles.json' with {type:'json'}
import {accounting,bindSpatialCatalog,deploymentEnv,isolateLiveHost,liveOptions,readSpatialCatalog,stageData,webPackConfig,writePackConfig} from './live-host.mjs'
import {switchPacks} from './g8-host.mjs'
import {initializeMatrixBudget, MATRIX_BUDGET, reserveMatrixLaunch} from './live-accounting.mjs'
import {guardMatrixDatabases, saveEvidence, saveMatrixSummary, scan, scanIsolated} from './live-evidence.mjs'
import {launchMetadata,requireMemoryGrant} from './live-options.mjs'
import {liveTable} from './table-runner.mjs'
import {initializeDevExtensionStorage} from '../../packages/gis/launcher-core/src/dev-extensions.ts'

test('GIS Host rejects missing, shared, linked and workspace-local broker paths',async t=>{
  const root = await mkdtemp(join(tmpdir(),'gis-broker-path-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const session = join(root,'session')
  const shared = join(root,'shared')
  await mkdir(session,{mode:0o700})
  await mkdir(shared)
  await chmod(shared,0o755)
  const broker = join(root,'broker.sqlite')
  const linked = join(root,'linked.sqlite')
  await symlink(broker,linked)
  await symlink(linked,broker+'-wal')
  const invalid = {code:'E2E_BROKER_PATH'}
  for (const path of [undefined,'relative.sqlite',join(shared,'broker.sqlite'),linked,broker,
    join(homedir(),'.local','state','dsh-gis','resource-broker.sqlite'),join(session,'broker.sqlite')]) {
    assert.throws(()=>deploymentEnv({GIS_RESOURCE_BROKER_DB:path},session),invalid)
  }
  await rm(broker+'-wal')
  assert.deepEqual(deploymentEnv({GIS_RESOURCE_BROKER_DB:broker},session),{GIS_RESOURCE_BROKER_DB:broker})
})

async function matrixFixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(),'gis-matrix-evidence-')))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const summary = join(root,'summary')
  const journeys = [{id:'maps',root:join(root,'scenario')},{id:'terrain',root:join(root,'scenario-two')}]
  const batch = join(root,'scenario-batch')
  await Promise.all([summary,batch,...journeys.map(journey=>journey.root)].map(dir=>mkdir(dir,{mode:0o700})))
  const env = {GIS_RESOURCE_BROKER_DB:join(batch,'broker.sqlite'),GIS_E2E_MATRIX_DB:join(batch,'matrix.sqlite')}
  return {root,summary,journeys,batch,env}
}

function matrixBill(budgetCap,requestId,requests) {
  const rows = Array.from({length:requests},(_,index)=>({requestId:`${requestId}-${index}`,model:'deepseek-flash',
    status:'settled',reserved:MATRIX_BUDGET.floor,promptTokens:0,completionTokens:1048576,totalTokens:1048576,
    estimatedCost:MATRIX_BUDGET.floor}))
  return {journal:'wal',rows,usage:{budgetCap,requests,committed:MATRIX_BUDGET.floor*requests,pending:0,overruns:0,
    failed:false,promptTokens:0,completionTokens:1048576*requests,totalTokens:1048576*requests}}
}

async function settleMatrix({env,journeys}) {
  const matrix = env.GIS_E2E_MATRIX_DB
  initializeMatrixBudget(matrix)
  for (const [index,{id,root}] of journeys.entries()) {
    const launch = launchMetadata([index === 0 ? 'gis-pack-cartography-pro' : 'gis-pack-terrain-hydro'])
    await saveEvidence(root,'launch.json',launch)
    const ledger = matrixBill(MATRIX_BUDGET.launch,id,index+1)
    await saveEvidence(root,'ledger.json',ledger)
    // Each launch settles from a separate process and exits before the summary opens the batch.
    const accounting = new URL('./live-accounting.mjs',import.meta.url)
    const worker = spawnSync(process.execPath,['--input-type=module','-e',`
      import { readFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { reserveMatrixLaunch } from ${JSON.stringify(accounting.href)};
      const [matrix, root] = process.argv.slice(1);
      const ledger = JSON.parse(readFileSync(join(root, 'ledger.json'), 'utf8'));
      reserveMatrixLaunch(matrix, root).settle(ledger);
    `,matrix,root],{env:{},timeout:10000,encoding:'utf8'})
    assert.ifError(worker.error)
    assert.equal(worker.signal,null)
    assert.equal(worker.status,0,worker.stderr)
  }
}

test('matrix summary reconciles settled launch processes and records the observed profile and mounts',async t=>{
  const fixture = await matrixFixture(t)
  await settleMatrix(fixture)
  const {summary} = fixture
  const cost = MATRIX_BUDGET.floor
  const expected = {budgetCap:MATRIX_BUDGET.total,committed:3*cost,remaining:MATRIX_BUDGET.total-3*cost,journeys:[
    {id:'maps',cliProfile:'gis-core',mountedPacks:['gis-pack-cartography-pro','gis-pack-foundation'],committed:cost},
    {id:'terrain',cliProfile:'gis-core',mountedPacks:['gis-pack-foundation','gis-pack-terrain-hydro'],committed:2*cost},
  ]}
  assert.deepEqual(await saveMatrixSummary(summary,fixture),expected)
  const path = join(summary,'matrix-summary.json')
  assert.deepEqual(JSON.parse(await readFile(path,'utf8')),expected)
  assert.equal((await stat(path)).mode & 0o777,0o600)
  assert.deepEqual(JSON.parse(await readFile(join(summary,'private-key-scan.json'),'utf8')),
    {scope:'private-keys-only',files:5,hits:0})
})

test('matrix summary refuses nonfinal counters, omitted spend and an active claim',async t=>{
  const fixture = await matrixFixture(t)
  await settleMatrix(fixture)
  const {summary,journeys,env} = fixture
  const root = journeys[0].root
  const ledger = matrixBill(MATRIX_BUDGET.launch,journeys[0].id,1)
  for (const usage of [{pending:1},{overruns:1},{failed:true},{failed:undefined}]) {
    await saveEvidence(root,'ledger.json',{...ledger,usage:{...ledger.usage,...usage}})
    await assert.rejects(saveMatrixSummary(summary,fixture),{code:'BUDGET'})
  }
  await saveEvidence(root,'ledger.json',{...ledger,journal:'delete'})
  await assert.rejects(saveMatrixSummary(summary,fixture),{code:'MATRIX_EVIDENCE'})
  const extra = {id:'extra',root:join(fixture.root,'extra')}
  await mkdir(extra.root,{mode:0o700})
  for (const journey of [...journeys,extra]) {
    await saveEvidence(journey.root,'ledger.json',matrixBill(MATRIX_BUDGET.launch,journey.id,4))
  }
  await saveEvidence(extra.root,'launch.json',launchMetadata([]))
  await assert.rejects(saveMatrixSummary(summary,{...fixture,journeys:[...journeys,extra]}),{code:'MATRIX_EVIDENCE'})
  for (const [index,journey] of journeys.entries()) {
    await saveEvidence(journey.root,'ledger.json',matrixBill(MATRIX_BUDGET.launch,journey.id,index+1))
  }
  await assert.rejects(saveMatrixSummary(summary,{...fixture,journeys:journeys.slice(0,1)}),{code:'MATRIX_EVIDENCE'})
  reserveMatrixLaunch(env.GIS_E2E_MATRIX_DB,root)
  await assert.rejects(saveMatrixSummary(summary,fixture),{code:'BUDGET'})
  await assert.rejects(stat(join(summary,'matrix-summary.json')),{code:'ENOENT'})
})

test('matrix scan counts literal leaks in the final text summary and binary sidecars',async t=>{
  const fixture = await matrixFixture(t)
  await settleMatrix(fixture)
  const {summary} = fixture
  const secret = randomUUID()
  const binary = Buffer.concat([Buffer.alloc(65530,0xff),Buffer.from(secret)])
  await writeFile(join(summary,'final-sidecar.bin'),binary)
  await assert.rejects(saveMatrixSummary(summary,{...fixture,secrets:new Set([secret,'"id": "maps"'])}),/LEAK/)
  assert.deepEqual(JSON.parse(await readFile(join(summary,'scan.json'),'utf8')),
    {scope:'credentials+private-keys',files:6,hits:2})
})

test('evidence and summary scans detect private keys even without credential needles',async t=>{
  const {summary,journeys} = await matrixFixture(t)
  const evidence = journeys[0].root
  const {privateKey,publicKey} = generateKeyPairSync('ed25519')
  const der = privateKey.export({format:'der',type:'pkcs8'})
  const pem = privateKey.export({format:'pem',type:'pkcs8'})
  const release = join(evidence,'release')
  const authoring = join(summary,'local-authoring')
  await mkdir(release)
  await mkdir(authoring)
  await writeFile(join(release,'ed25519-public.pem'),publicKey.export({format:'pem',type:'spki'}))
  await writeFile(join(authoring,'receipt.json'),JSON.stringify({domain:'local-authoring'}))
  await scan(summary,new Set(),[evidence])
  assert.deepEqual(JSON.parse(await readFile(join(summary,'private-key-scan.json'),'utf8')),
    {scope:'private-keys-only',files:2,hits:0})
  for (const [directory,name,bytes] of [
    [release,'notes.txt',pem],
    [authoring,'artifact.bin',Buffer.concat([Buffer.alloc(65528,0xff),der])],
    [summary,'payload.json',JSON.stringify({data:der.toString('base64')})],
    [release,'retained.KEY','redacted fixture'],
    [authoring,'local-authoring.pem','redacted fixture'],
    [summary,'release-signing.der','redacted fixture'],
  ]) await writeFile(join(directory,name),bytes)
  await assert.rejects(scan(summary,new Set(),[evidence]),/LEAK/)
  assert.deepEqual(JSON.parse(await readFile(join(summary,'private-key-scan.json'),'utf8')),
    {scope:'private-keys-only',files:9,hits:6})
})

test('a private-key-only scan preserves the isolated credential report',async t=>{
  const {root,summary,journeys} = await matrixFixture(t)
  const credential = join(root,'fixture.env')
  const key = randomUUID()
  await writeFile(credential,'DEEPSEEK_API_KEY='+key,{mode:0o600})
  const scanPath = join(summary,'scan.json')
  const evidence = journeys[0].root
  await saveEvidence(summary,'matrix-summary.json',{status:'PASS'})
  await scanIsolated(summary,credential,'deepseek-flash',[evidence])
  assert.deepEqual(JSON.parse(await readFile(scanPath,'utf8')),{scope:'credentials+private-keys',files:1,hits:0})
  await saveEvidence(summary,'matrix-summary.json',{credential})
  await saveEvidence(evidence,'journey-result.json',{key})
  await assert.rejects(scanIsolated(summary,credential,'deepseek-flash',[evidence]),/LEAK/)
  const report = await readFile(scanPath,'utf8')
  assert.deepEqual(JSON.parse(report),{scope:'credentials+private-keys',files:3,hits:2})
  await scan(summary,['',Buffer.alloc(0)],[evidence])
  assert.deepEqual(JSON.parse(await readFile(join(summary,'private-key-scan.json'),'utf8')),
    {scope:'private-keys-only',files:3,hits:0})
  assert.equal(await readFile(scanPath,'utf8'),report)
  await assert.rejects(scanIsolated(summary,credential,'deepseek-flash',[root]),/MATRIX_SCAN/)
  assert.equal(await readFile(scanPath,'utf8'),report)
})

test('both batch databases stay outside canonical scenario roots and use private paths',async t=>{
  const {root,journeys,batch,env} = await matrixFixture(t)
  const roots = journeys.map(journey=>journey.root)
  const alias = join(root,'second-alias')
  await symlink(roots[1],alias)
  const scenarioRoots = [roots[0],alias]
  const [broker,matrix] = [env.GIS_RESOURCE_BROKER_DB,env.GIS_E2E_MATRIX_DB]
  assert.deepEqual(guardMatrixDatabases(env,scenarioRoots),env)
  assert.deepEqual(guardMatrixDatabases(env,[join(root,'next-scenario')]),env)
  for (const [name,code] of [['GIS_RESOURCE_BROKER_DB','E2E_BROKER_PATH'],['GIS_E2E_MATRIX_DB','E2E_MATRIX_PATH']]) {
    for (const path of [undefined,'relative.sqlite',join(roots[0],'state.sqlite'),join(roots[1],'state.sqlite'),
      join(alias,'state.sqlite'),batch+'/../scenario/state.sqlite']) {
      assert.throws(()=>guardMatrixDatabases({...env,[name]:path},scenarioRoots),{code})
    }
  }
  assert.throws(()=>guardMatrixDatabases({...env,GIS_E2E_MATRIX_DB:broker},scenarioRoots),{code:'E2E_MATRIX_PATH'})
  assert.throws(()=>guardMatrixDatabases({...env,GIS_E2E_MATRIX_DB:broker+'-wal'},scenarioRoots),{code:'E2E_MATRIX_PATH'})
  const target = join(roots[0],'state.sqlite')
  await writeFile(target,'private',{mode:0o600})
  await symlink(target,broker+'-wal')
  assert.throws(()=>guardMatrixDatabases(env,scenarioRoots),{code:'E2E_BROKER_PATH'})
  await rm(broker+'-wal')
  await link(target,matrix)
  assert.throws(()=>guardMatrixDatabases(env,scenarioRoots),{code:'E2E_MATRIX_PATH'})
  await rm(matrix)
  await chmod(batch,0o755)
  assert.throws(()=>guardMatrixDatabases(env,scenarioRoots),{code:'E2E_BROKER_PATH'})
  assert.throws(()=>guardMatrixDatabases({...env,GIS_RESOURCE_BROKER_DB:join(root,'broker.sqlite')},scenarioRoots),
    {code:'E2E_MATRIX_PATH'})
})

test('explicit Web pack startup refuses to fork without a memory grant',async()=>{
  const open = isolateLiveHost({})
  const args = ['--pack','foundation']
  await assert.rejects(open('unused','','web','deepseek-flash',args),{code:'MEMORY_GRANT_REQUIRED'})
  assert.equal(liveOptions([...args,'--authorize-memory']).authorizeMemory,true)
})

test('verified table and switch launchers forward the operator memory grant',async t=>{
  const {root} = await matrixFixture(t)
  const previous = process.env.GIS_SANDBOX_MODE
  t.after(()=>{
    if (previous === undefined) delete process.env.GIS_SANDBOX_MODE
    else process.env.GIS_SANDBOX_MODE = previous
  })
  const stop = new Error('offline launch probe')
  const table = (open,path,flags)=>liveTable(open,[],'deepseek-flash',1,path,flags)
  for (const [mode,sandbox,invoke] of [
    ['native','L1_BWRAP',table],['oci','L1_OCI',table],
    ['switch','L1_BWRAP',(open,path,flags)=>switchPacks(path,'packs',flags,open)],
  ]) {
    process.env.GIS_SANDBOX_MODE = sandbox
    const open = async (_root,_directory,actualMode,_model,flags)=>{
      assert.equal(actualMode,mode)
      requireMemoryGrant(actualMode,liveOptions(flags),true)
      throw stop
    }
    await assert.rejects(invoke(open,join(root,mode+'-denied'),[]),{code:'MEMORY_GRANT_REQUIRED'})
    await assert.rejects(invoke(open,join(root,mode),['--authorize-memory']),error=>error === stop)
  }
})

test('activation forks the live entrypoint and scans final evidence for leaked credentials',async t=>{
  const home = await mkdtemp(join(tmpdir(),'gis-live-entry-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  const root = join(home,'evidence')
  const file = join(home,'fixture.env')
  const key = randomUUID()
  await mkdir(root,{mode:0o700})
  await writeFile(file,'DEEPSEEK_API_KEY='+key,{mode:0o600})
  await writeFile(join(root,'artifact.bin'),Buffer.from('x'.repeat(65530)+key))
  const env = {PATH:process.env.PATH,HOME:home,GIS_LAUNCHER_ENV_FILE:file,FILE_ALIAS:file,API_KEY:key,GIS_E2E_BUDGET_CAP:'0'}
  const host = await isolateLiveHost(env)(root,'','activation','deepseek-flash')
  await assert.rejects(host.close(),/HOST_CLEANUP/)
  assert.equal(host.auth.model,'deepseek-flash')
  assert.deepEqual(Object.keys(env).sort(),['GIS_E2E_BUDGET_CAP','HOME','PATH'])
  const {usage} = JSON.parse(await readFile(join(root,'ledger.json'),'utf8'))
  assert.equal(usage.requests,0)
  const report = JSON.parse(await readFile(join(root,'scan.json'),'utf8'))
  assert.equal(report.scope,'credentials+private-keys')
  assert.equal(report.hits,1)
})

test('only the separate developer release and explicit launch grant admit authoring',()=>{
  const regular = liveOptions()
  assert.equal(regular.includeDev,false)
  assert.equal(regular.authorizeGeoaiDev,false)
  assert.deepEqual(regular.packs,['gis-pack-workbench-all'])
  for (const flag of ['--include-dev','--authorize-geoai-dev']) {
    assert.throws(()=>liveOptions([flag]),/Pair/)
  }
  assert.throws(()=>liveOptions(['--include-dev=false','--authorize-geoai-dev']))
  const dev = liveOptions(['--include-dev','--authorize-geoai-dev'])
  assert.equal(dev.includeDev,true)
  assert.equal(dev.authorizeGeoaiDev,true)
  assert.deepEqual(dev.packs,['gis-pack-geoai-dev'])
  assert.equal(dev.enableTools,false)
  const packs = compilePacks(profiles.deferredRemote)
  for (const options of [regular,dev]) {
    const patch = launcherPatch(compose(packs,options.packs,options.authorizeGeoaiDev))
    const policy = patch.find(row=>row.id==='preset-gis-core').config.plugins.find(row=>row.id==='gis-workbench-policy')
    assert.equal(policy.config.authoring === true,options.includeDev)
    assert.equal(patch.some(row=>row.insert?.some(p=>p.id==='gis-agent-plugin-creation')),options.includeDev)
  }
})

test('every declared pack name resolves, and the developer grant admits only its three partners',()=>{
  const grant = ['--include-dev','--authorize-geoai-dev']
  const packs = compilePacks(profiles.deferredRemote)
  assert.equal(Object.keys(packs).length,20)
  for (const id of Object.keys(packs)) {
    const args = id === 'gis-pack-geoai-dev' ? grant : []
    const choice = liveOptions([...args,'--pack',id+'.dspack'])
    assert.equal(choice.explicitPack,true)
    assert.deepEqual(choice.packs,[id])
  }
  for (const id of ['terrain-hydro','remote-sensing','qgis']) {
    const choice = liveOptions([...grant,'--pack',id])
    assert.deepEqual(choice.packs,['gis-pack-'+id,'gis-pack-geoai-dev'])
    compose(packs,choice.packs,choice.authorizeGeoaiDev)
  }
  for (const args of [
    [...grant,'--pack','workbench-all'],[...grant,'--pack','geoai-dev','--pack','workbench-all'],
    [...grant,'--pack','vector-data'],[...grant,'--pack','qgis','--pack','terrain-hydro'],
    ['--pack','geoai-dev'],['--pack','../qgis.dspack'],['--pack','unknown'],['--pack','qgis','--pack','qgis'],
  ]) assert.throws(()=>liveOptions(args),/PACK_SET_INVALID/)
})

test('empty and null caps are unlimited while default, zero and priced finite caps retain their meaning',()=>{
  const priced = {GIS_E2E_INPUT_RATE:'5',GIS_E2E_OUTPUT_RATE:'10'}
  assert.equal(accounting({}).budgetCap,8388608)
  for (const cap of ['',null]) {
    assert.equal(accounting({GIS_E2E_BUDGET_CAP:cap}).budgetCap,null)
    assert.equal(accounting({...priced,GIS_E2E_BUDGET_CAP:cap}).budgetCap,null)
  }
  for (const cap of ['0','100']) assert.equal(accounting({...priced,GIS_E2E_BUDGET_CAP:cap}).budgetCap,Number(cap))
  assert.throws(()=>accounting(priced),/BUDGET/)
  for (const cap of [' ','-1','01','1.5','8388609']) assert.throws(()=>accounting({GIS_E2E_BUDGET_CAP:cap}),/BUDGET/)
})

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(),'gis-cache-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const src = join(root,'.cache','inputs')
  const ws = join(root,'workspace')
  await mkdir(src,{recursive:true})
  await mkdir(ws)
  return {root,src,ws}
}

test('a hidden cache yields an independent visible workspace tree and cannot replace it', async t=>{
  const {src,ws} = await fixture(t)
  const name = '样区/roads.gpkg'
  const bytes = Buffer.from([0,1,127,255])
  await mkdir(join(src,'样区'))
  await writeFile(join(src,name),bytes)
  const {stageData:source} = liveOptions(['--stage-data',src])
  const dest = join(await stageData(source,ws),name)
  assert.equal(dest,join(ws,'data',name))
  assert(!dest.split(sep).some(part=>part.startsWith('.')))
  await writeFile(join(src,name),'changed')
  await assert.rejects(stageData(src,ws),{code:'EEXIST'})
  assert.deepEqual(await readFile(dest),bytes)
})

test('staging rejects traversal, overlap, hidden destinations and credential directories',async t=>{
  const {root,src,ws} = await fixture(t)
  await mkdir(join(root,'.work'))
  for (const [from,to] of [[src+'/../inputs',ws],[src,ws+'/../workspace'],[src,join(root,'.work')],
    [root,ws],[src,src],[src,root]]) {
    await assert.rejects(stageData(from,to),/STAGE_PATH/)
  }
  await assert.rejects(stageData(src,ws,join(src,'external.env')),/STAGE_PATH/)
  assert.throws(()=>liveOptions(['--stage-data','']),/STAGE_SOURCE/)
  for (const name of ['.hidden','bad\\name','drive:leaf']) {
    await writeFile(join(src,name),'private')
    await assert.rejects(stageData(src,ws),/PATH/)
    await rm(join(src,name))
  }
  await stageData(src,ws)
})

test('staging refuses file, directory and ancestor links on either side',async t=>{
  const {root,src,ws} = await fixture(t)
  const outside = join(root,'outside')
  await writeFile(outside,'private')
  const alias = join(root,'alias')
  await symlink(root,alias)
  await assert.rejects(stageData(join(alias,'.cache','inputs'),ws),/STAGE_PATH/)
  await assert.rejects(stageData(src,join(alias,'workspace')),/STAGE_PATH/)
  await mkdir(join(src,'nested'))
  const child = join(src,'nested','escape')
  for (const target of [root,outside]) {
    await symlink(target,child)
    await assert.rejects(stageData(src,ws),/STAGE_SOURCE/)
    await rm(child)
  }
  await link(outside,child)
  await assert.rejects(stageData(src,ws),/STAGE_SOURCE/)
  await rm(child)
  await symlink(root,join(ws,'data'))
  await assert.rejects(stageData(src,ws),{code:'EEXIST'})
  assert.equal(await readFile(outside,'utf8'),'private')
})

test('Zarr metadata leaves copy inside a validated tree under assets',async t=>{
  const {src,ws} = await fixture(t)
  const leaves = ['.zarray','.zgroup','.zattrs','.zmetadata','zarr.json']
  const dataset = join(src,'rain.zarr','daily')
  await mkdir(dataset,{recursive:true})
  for (const leaf of leaves) await writeFile(join(dataset,leaf),leaf)
  const flags = liveOptions(['--stage-data',src,'--stage-layout','assets'])
  const dest = await stageData(flags.stageData,ws,undefined,flags.stageLayout)
  assert.equal(dest,join(ws,'assets'))
  for (const leaf of leaves) assert.equal(await readFile(join(dest,'rain.zarr','daily',leaf),'utf8'),leaf)
})

test('the Zarr exception rejects outside metadata, links, hidden parents and long relative paths',async t=>{
  const {src,ws} = await fixture(t)
  const dataset = join(src,'rain.zarr')
  await mkdir(dataset)
  const outside = join(src,'.zgroup')
  await writeFile(outside,'{}')
  await assert.rejects(stageData(src,ws),/PATH/)
  const leaf = join(dataset,'.zattrs')
  await symlink(outside,leaf)
  await rm(outside)
  await assert.rejects(stageData(src,ws),/PATH/)
  await rm(leaf)
  await mkdir(leaf)
  await assert.rejects(stageData(src,ws),/PATH/)
  await rm(leaf,{recursive:true})
  const hidden = join(dataset,'.hidden')
  await mkdir(hidden)
  await writeFile(join(hidden,'.zarray'),'{}')
  await assert.rejects(stageData(src,ws),/PATH/)
  await rm(hidden,{recursive:true})
  const long = join(dataset,'a'.repeat(245),'b'.repeat(245))
  await mkdir(long,{recursive:true})
  await writeFile(join(long,'.zmetadata'),'{}')
  await assert.rejects(stageData(src,ws),/PATH/)
  await assert.rejects(stat(join(ws,'data')),{code:'ENOENT'})
})

test('pack deployment is created exclusively inside a private canonical instance',async t=>{
  const {root,ws} = await fixture(t)
  const outside = join(root,'outside.json')
  await writeFile(outside,'public')
  for (const input of [outside,JSON.stringify(outside),'null','[]']) {
    assert.throws(()=>liveOptions(['--pack-config',input]),/UNSAFE_PACK_CONFIG/)
  }
  const config = liveOptions(['--pack-config','{"gis-pointcloud-io":{"foo":true}}']).packConfig
  const instance = join(ws,'instance')
  await mkdir(instance,{mode:0o700})
  const alias = join(ws,'alias')
  await symlink(instance,alias)
  await assert.rejects(writePackConfig(alias,config),/UNSAFE_PACK_CONFIG/)
  const target = join(instance,'pack-config.json')
  await symlink(outside,target)
  await assert.rejects(writePackConfig(instance,config),{code:'EEXIST'})
  assert.equal(await readFile(outside,'utf8'),'public')
  await rm(target)
  assert.equal(await writePackConfig(instance,config),target)
  assert.equal((await stat(target)).mode & 0o777,0o600)
  assert.deepEqual(JSON.parse(await readFile(target,'utf8')),config)
})

test('Web classification overrides compile as a complete deployment row',async t=>{
  const {root} = await fixture(t)
  const id = 'gis-raster-classification'
  const options = liveOptions(['--pack','terrain-hydro','--pack-config',JSON.stringify({[id]:{maxIntervalCells:65536}})])
  const config = webPackConfig(root,options)
  const selection = compose(compilePacks(profiles.deferredRemote),options.packs,false)
  const patch = launcherPatch(selection,config)
  const row = patch.find(item=>item.id === 'gis-context-bridge').config.thematicActivation.pluginConfigs[id]
  const compiled = JSON.parse(JSON.parse(row.expression.slice('JSON.parse('.length,-1)))
  assert.deepEqual(compiled,config[id])
  assert.deepEqual(compiled.trustedRoots,[join(root,'work')])
  assert.equal(compiled.python,'/usr/bin/python3')
  assert.equal(compiled.maxCells,262144)
  assert.equal(compiled.maxIntervalCells,65536)
  assert(compiled.memoryBytes && compiled.maxFileBytes && compiled.maxTempBytes && compiled.maxRegions && compiled.timeoutMs)
  assert.deepEqual(options.packConfig[id],{maxIntervalCells:65536})
  assert.throws(()=>webPackConfig(root,{packConfig:{[id]:null}}),/UNSAFE_PACK_CONFIG/)
})

test('the authorized dev Host shares its provisioned store and public key with every selected consumer',async t=>{
  const {root} = await fixture(t)
  const options = liveOptions(['--include-dev','--authorize-geoai-dev','--pack','qgis','--session-2'])
  assert.equal(options.session2,true)
  const storage = initializeDevExtensionStorage(root,options.packs,options.authorizeGeoaiDev)
  const selection = compose(compilePacks(profiles.deferredRemote),options.packs,true)
  const patch = launcherPatch(selection,{},process.platform,storage)
  const preset = patch.find(row=>row.id === 'preset-gis-core').config.plugins
  const activation = patch.find(row=>row.id === 'gis-plugin-activation').config
  const devHost = patch.flatMap(row=>row.insert ?? []).find(row=>row.id === 'gis-agent-plugin-creation')
  const io = preset.find(row=>row.id === 'gis-io-convert').config
  const qgis = preset.find(row=>row.id === 'gis-ext-qgis-processing').config
  assert.deepEqual(devHost.config.devExtensions,storage)
  assert.deepEqual(activation.extensions,storage.extensions)
  assert.deepEqual(io.extensions,storage.extensions)
  assert.equal(qgis.extensionStoreRoot,storage.extensions.storeRoot)
  assert.equal(qgis.extensionPublicKeyPath,storage.extensions.publicKeyPath)
  assert.equal(qgis.extensionRevocationPublicKeyPath,storage.extensions.revocationPublicKeyPath)
  assert.equal((await stat(storage.keyDirectory)).mode & 0o777,0o700)
  assert.equal((await stat(join(storage.keyDirectory,'ed25519-private.pem'))).mode & 0o777,0o600)
})

test('the spatial catalog admits only the observed Session while keeping the source template intact',async t=>{
  const {root} = await fixture(t)
  const path = join(root,'template.json')
  const entry = {path:'data/sichuan.gpkg',sha256:'a'.repeat(64),revision:'r1',sessionIds:[],layers:{
    stations:{table:'stations',primaryKey:'fid',columns:{fid:'int64'}},
    subbasins:{table:'subbasins',primaryKey:'fid',columns:{fid:'int64'}},
  }}
  const catalog = {version:1,datasets:{sichuan:entry}}
  await writeFile(path,JSON.stringify(catalog),{mode:0o600})
  const args = ['--enable-tools','--pack','vector-data','--spatial-db-catalog',path]
  const options = liveOptions(args)
  const compiled = webPackConfig(root,options)['gis-spatial-db']
  assert.equal(compiled.runtimeRoot,join(root,'work'))
  assert.equal(compiled.workspaceRoot,join(root,'work'))
  await assert.rejects(stat(compiled.catalog),{code:'ENOENT'})
  const template = await readSpatialCatalog(options.spatialCatalog)
  await assert.rejects(bindSpatialCatalog(root,template,'../wrong'),/SPATIAL_DB_SESSION/)
  assert.deepEqual(await bindSpatialCatalog(root,template,'live-id'),{sessionId:'live-id',datasets:['sichuan']})
  assert.deepEqual(JSON.parse(await readFile(compiled.catalog,'utf8')),
    {version:1,datasets:{sichuan:{...entry,sessionIds:['live-id']}}})
  assert.deepEqual(JSON.parse(await readFile(path,'utf8')),catalog)
  assert.equal((await stat(compiled.catalog)).mode & 0o777,0o600)
  await assert.rejects(bindSpatialCatalog(root,template,'unexpected-id'),{code:'EEXIST'})
  await assert.rejects(readSpatialCatalog(compiled.catalog),/SPATIAL_DB_CATALOG/)
  await chmod(path,0o644)
  await assert.rejects(readSpatialCatalog(path),/SPATIAL_DB_CATALOG/)
  assert.throws(()=>liveOptions(['--pack','vector-data','--spatial-db-catalog',path]),/SPATIAL_DB_CATALOG/)
})
