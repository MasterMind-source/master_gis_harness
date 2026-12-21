import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'

const fixture = JSON.parse(readFileSync(process.env.GIS_NATIVE_FIXTURES, 'utf8'))
const { name, workspace, revision, packageSha, executable, version, python, bubblewrap } = fixture
const photo = name === 'photo-camera'
const tool = photo ? 'photo.camera.inspect' : 'gis_ext_qgis_processing.run'
const sid = 'release-gis-' + name
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const packageEntry = import.meta.resolve('@deepseek-ai/dsh-gis-' + name)
const report = { status: 'FAIL', sessionId: sid, workspace, revision, packageSha256: packageSha, entry: packageEntry,
  checks: [], calls: [], plugins: {} }
function save() {
  writeFileSync(fixture.report, JSON.stringify(report, null, 2) + '\n')
}

test('packaged GIS tool through the real Loader, Session and native tool executor', async t => {
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose(); save() })
  ctx.baseUrl = pathToFileURL(resolve(fixture.host) + '/').href
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const basic = ['session','session-projection','system-prompt','tools','tool-executor-native',...(photo ? ['subprocess-local'] : []),'sandbox-policy']
  const entries = basic.map(name => ({
    id: name, name: '@deepseek-ai/dsh-' + name,
    ...(name === 'sandbox-policy' ? { config: { workspaceRoot:workspace, mode:'workspace-write' } } : {}),
  }))
  const config = { workspaceRoot: workspace, python, bubblewrap, executable, backendVersion: version,
    executableSha256: digest(readFileSync(executable)) }
  entries.push({ id: name, name: packageEntry, config })
  const profile = join(fixture.host, 'cordis.test.yml')
  writeFileSync(profile, JSON.stringify(entries))
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(profile).href } })
  await ctx.loader.await()
  for (const entry of ctx.loader.entries()) if (entry.fiber) await entry.fiber.await()
  assert(ctx.sessions && ctx.tools && (!photo || ctx.subprocess))
  const loaded = [...ctx.loader.entries()]
  const plugin = loaded.find(entry => entry.id===name || entry.id?.endsWith(':'+name))
  report.loaderEntries = loaded.map(entry => ({ id: entry.id, active: Boolean(entry.fiber),
    state:entry.fiber?.state, inject:entry.fiber?.inject, error: entry.error?.message }))
  assert(plugin?.fiber, JSON.stringify(report.loaderEntries))
  await plugin.fiber.await()
  assert.deepEqual(ctx.tools.schemas().map(schema => schema.name), [tool], JSON.stringify(report.loaderEntries))
  report.plugins[name] = { status: 'PASS', registration: tool, entry: packageEntry, nativeProfile: 'cordis.test.yml' }
  const session = ctx.sessions.create(sid, { meta: { cwd: workspace } })
  const agent = { id: sid, session, ctx }
  async function call(id, args, expectedError) {
    const result = (await ctx.tools.execute({ agent, signal: AbortSignal.timeout(35_000),
      calls: [{ type:'tool-call', id, name:tool, arguments:JSON.stringify(args) }] })).results[0]?.result
    const row = { id, name:tool, args, expected:expectedError?.source ?? 'success', result, status:'FAIL' }
    report.calls.push(row)
    try {
      assert(result, 'Native executor did not return a result')
      assert.equal(result.isError, Boolean(expectedError), JSON.stringify(result))
      if (expectedError) assert.match(JSON.stringify(result), expectedError)
      else assert(result.value, 'Missing structured result')
      row.status = 'PASS'
      return result.value
    } finally { save() }
  }
  if (photo) {
    const item = { path:'camera.jpg', imageId:'calibration-fixture' }
    const args = { images:[item, {path:'plain.jpg',imageId:'no-exif'}], cameraModelRef:null, controlDatasetRef:null,
      limits:{maxBytes:2**20,timeoutMs:20_000} }
    const result = await call('photo', args)
    assert.equal(result.receipt.session_id, sid)
    assert.equal(result.receipt.call_id, 'photo')
    assert.equal(result.images[0].metadata.focal_length_mm, 35)
    assert.equal(result.images[1].metadata.focal_length_mm, null)
    await call('traversal', { ...args, images:[{...item,path:'../camera.jpg'}] }, /PATH_DENIED/)
    await call('symlink', { ...args, images:[{...item,path:'linked.jpg'}] }, /PATH_DENIED/)
    await call('corrupt', { ...args, images:[{...item,path:'broken.jpg'}] }, /FILE_CORRUPT/)
    await call('duplicate', { ...args, images:[item,item] }, /INVALID_ARGUMENT/)
  } else {
    const args = { algorithmId:'native:centroids', input:'control.gpkg', layer:'polygons', allParts:false, output:'centroids.gpkg' }
    const result = await call('centroids', args)
    assert.equal(result.sessionId, sid)
    assert.equal(result.callId, 'centroids')
    assert.equal(result.output.featureCount, 2)
    const bytes = readFileSync(join(workspace,args.output))
    assert.equal(result.output.sha256, digest(bytes))
    const { extendedAssetSnapshotDigest } = await import(packageEntry)
    const hull = await call('hull', { algorithmId:'native:convexhull', input:args.input, layer:args.layer,
      output:'hulls.gpkg', assetSnapshotDigest: extendedAssetSnapshotDigest })
    assert.equal(hull.output.featureCount, 2)
    assert.equal(hull.output.sha256, digest(readFileSync(join(workspace, 'hulls.gpkg'))))
    if (fixture.hydroDem) {
      const hydro = { algorithmId: 'hydro:watershed_bundle', input: fixture.hydroDem, output: 'drainage',
        assetSnapshotDigest: extendedAssetSnapshotDigest, parameters: { STREAM_THRESHOLD: 3, INCLUDE_OUTLETS: true } }
      const bundle = await call('hydro-bundle', hydro)
      const published = join(workspace, hydro.output)
      const expected = ['basins.tif', 'filled_dem.tif', 'flow_acc.tif', 'flow_dir.tif', 'hydro_summary.json',
        'outlets.gpkg', 'streams.gpkg']
      assert.equal(bundle.output.mode, 'directory')
      assert.deepEqual(readdirSync(published).sort(), expected)
      assert.deepEqual(bundle.output.files.map(file => file.relative_path).sort(), expected)
      for (const file of bundle.output.files) {
        const data = readFileSync(join(published, file.relative_path))
        assert.equal(file.bytes, data.length)
        assert.equal(file.sha256, digest(data))
        assert.equal(file.format, file.relative_path.split('.').at(-1))
      }
      const inspection = spawnSync(python, ['-I', '-B', fixture.hydroInspector, 'inspect', published], { encoding: 'utf8' })
      assert.equal(inspection.status, 0, inspection.stderr)
      assert.deepEqual(JSON.parse(inspection.stdout), bundle.output.files.find(file => file.format === 'json').readback)
      await call('hydro-overwrite', hydro, /OUTPUT_EXISTS/)
    }
    await call('overwrite',args,/OUTPUT_EXISTS/)
    assert.deepEqual(readFileSync(join(workspace,args.output)),bytes)
    await call('traversal',{...args,output:'../blocked.gpkg'},/PATH_DENIED/)
    await call('unknown-algorithm',{...args,algorithmId:'native:undeclared',output:'blocked.gpkg'},/native:centroids|CAPABILITY_NOT_APPROVED/)
    assert(!existsSync(join(workspace,'blocked.gpkg')))
  }
  await plugin.fiber.dispose()
  assert.equal(ctx.tools.schemas().length,0)
  report.checks.push({ name:'Disposal unregisters the tool',status:'PASS' })
  report.status = 'PASS'
})
