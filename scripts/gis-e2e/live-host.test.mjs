/** Linux-only cache and release checks with no provider traffic. */
import assert from 'node:assert/strict'
import {link, mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join, sep} from 'node:path'
import test from 'node:test'
import {launcherPatch} from '../../packages/gis/bundle-manifest/compile.mjs'
import {compilePacks, compose} from '../../packages/gis/bundle-manifest/packs.mjs'
import profiles from '../../packages/gis/bundle-manifest/profiles.json' with {type:'json'}
import {liveOptions,stageData} from './live-host.mjs'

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
