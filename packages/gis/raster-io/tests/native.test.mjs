/** Packed package consumption with real native services and Loader; no model provider required. */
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
import { parseDescriptor, outputSchema } from './validation-schema.js'
const Plugin = await import('@deepseek-ai/dsh-gis-raster-io')
const python = process.env.GIS_TEST_PYTHON
const payload = process.env.GIS_TEST_PAYLOAD
const evidence = process.env.GIS_TEST_EVIDENCE
if (!python || !payload || !evidence) throw new Error('Approved Python, packed payload and evidence directory required')
assert.equal(import.meta.resolve('@deepseek-ai/dsh-gis-raster-io'), process.env.GIS_TEST_PACKAGE_ENTRY)
const digest = data => createHash('sha256').update(data).digest('hex')
const configFor = root => ({ python, trustedRoots: [root], maxFileBytes: 67108864, maxCells: 10000000, memoryBytes: 1073741824, timeoutMs: 30000 })
async function services(ctx) {
  for (const service of [SystemPrompt, ToolRuntime, NativeToolExecutor, LocalSubprocessRuntime, SessionStore]) await ctx.plugin(service)
}
function caller(ctx, root) {
  const session = ctx.sessions.create(undefined, { meta: { cwd: root } })
  const agent = { id: session.id, session, ctx }
  let id = 0
  return async (args = { input: 'input.tif' }, carrier = agent, signal = new AbortController().signal) => {
    const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: `inspect-${++id}`, name: 'raster.inspect', arguments: JSON.stringify(args) }], ...(carrier ? { agent: carrier } : {}), signal })
    return batch.results[0].result
  }
}
// A real PID, associated with the exact private job path, must be alive before interruption.
async function workerPid(job) {
  const deadline = Date.now() + 1000
  while (Date.now() < deadline) {
    for (const entry of await readdir('/proc')) {
      if (!/^\d+$/.test(entry)) continue
      let command
      try { command = await readFile(`/proc/${entry}/cmdline`, 'utf8') } catch (error) { if (['ENOENT','ESRCH','EACCES'].includes(error.code)) continue; throw error }
      if (command.split('\0').includes(job) && !command.includes('runner.js')) return Number(entry)
    }
    await delay(5)
  }
  throw new Error('Worker PID rendezvous failed')
}
function absent(pid) { assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }) }

test('packed native inspect, authorization, closed descriptor, PID cancellation/deadline/dispose and cleanup', { timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'raster-native-'))
  const ctx = new Context()
  const records = []
  try {
    await services(ctx)
    const call = caller(ctx, root), config = configFor(root)
    let plugin = ctx.plugin(Plugin, config); await plugin
    assert.equal(ctx.tools.schemas().filter(t => t.name === 'raster.inspect').length, 1)
    const bytes = await readFile(new URL('./data/public/byte.tif', import.meta.url))
    await writeFile(join(root, 'input.tif'), bytes)
    const before = await readdir(tmpdir())
    const ok = await call(); assert.equal(ok.isError, false, JSON.stringify(ok))
    assert.equal(ok.value.width, 20); assert.equal(ok.value.height, 20); assert.equal(ok.value.gdalVersion, '3.11.5')
    assert.equal(ok.value.bands[0].noData, null)
    assert.deepEqual(parseDescriptor(ok.value, 'input.tif'), ok.value)
    const normalized = structuredClone(ok.value)
    normalized.files.forEach(f => { f.modifiedAt = '<source mtime>' })
    assert.deepEqual({ schema: outputSchema, descriptor: normalized }, JSON.parse(await readFile(new URL('./inspect.snapshot.json', import.meta.url), 'utf8')))
    assert.deepEqual(ok.content, [{ type: 'text', text: JSON.stringify(ok.value) }])
    for (const mutate of [r=>{r.transform=[]},r=>{delete r.crsWkt},r=>{r.science.registration='PASS'},r=>{r.files[0].sha256='bad'},r=>{r.bandCount=33},r=>{r.path='other.tif'},r=>{r.warnings=[]}]) {
      const invalid=structuredClone(ok.value); mutate(invalid); assert.throws(()=>parseDescriptor(invalid,'input.tif'), /CONTRACT/)
    }
    assert.equal((await call({ input:'input.tif', driver:'VRT' })).isError, true)
    assert.equal((await call({ input:'../input.tif' })).isError, true)
    assert.equal((await call(undefined, null)).isError, true)
    let spawned = false
    const original = ctx.subprocess.spawn.bind(ctx.subprocess)
    ctx.subprocess.spawn = (...args) => { spawned = true; return original(...args) }
    let policyCalled = false
    const policy = ctx.on('tools/pre-execute', () => { policyCalled = true; return {kind:'deny',reason:'test authorization denial'} })
    const denial = await call(); assert.equal(denial.isError, true); assert.match(JSON.stringify(denial), /test authorization denial/)
    assert.equal(policyCalled, true); assert.equal(spawned, false); policy()
    const abort = new AbortController(); abort.abort(); assert.equal((await call(undefined, undefined, abort.signal)).isError, true)
    ctx.subprocess.spawn = original
    await plugin.dispose(); assert.ok(!ctx.tools.schemas().some(t=>t.name==='raster.inspect'))
    assert.equal((await call()).isError, true)
    plugin = ctx.plugin(Plugin, {...config, trustedRoots:[join(root,'other')]}); await plugin
    assert.equal((await call()).isError, true); await plugin.dispose()
    for (const mode of ['cancel', 'timeout', 'dispose']) {
      let spawnedResolve
      const ready = new Promise(resolve => { spawnedResolve = resolve })
      ctx.subprocess.spawn = spec => { const handle = original(spec); spawnedResolve({handle, job:spec.argv.at(-1)}); return handle }
      plugin = ctx.plugin(Plugin, {...config, timeoutMs: mode === 'timeout' ? 1500 : 30000}); await plugin
      const control = new AbortController()
      const pending = call(undefined, undefined, control.signal)
      const {handle, job} = await ready
      const pid = await workerPid(job)
      process.kill(pid, 'SIGSTOP')
      setTimeout(() => { try { process.kill(pid, 'SIGCONT') } catch {} }, 5000).unref()
      process.kill(pid, 0)
      let disposal
      if (mode === 'cancel') control.abort()
      if (mode === 'dispose') disposal = plugin.dispose()
      const result = await pending
      await disposal
      assert.equal(result.isError, true, mode)
      assert.match(JSON.stringify(result), mode === 'timeout' ? /TIMEOUT/ : /CANCELLED|abort|cancel/i)
      assert.equal(await handle.waitForExit(), true); absent(pid)
      await assert.rejects(readFile(job), {code:'ENOENT'})
      records.push({mode,pid,aliveBeforeInterrupt:true,waitForExit:true,pidAbsentAfterSettlement:true,privateJobRemoved:true,result})
      await plugin.dispose(); ctx.subprocess.spawn = original
      assert.ok(!ctx.tools.schemas().some(t=>t.name==='raster.inspect'))
    }
    const after = await readdir(tmpdir())
    assert.deepEqual(after.filter(n=>n.startsWith('gis-raster-inspect-')),before.filter(n=>n.startsWith('gis-raster-inspect-')))
    assert.deepEqual(await readdir(root), ['input.tif'])
    assert.equal(digest(await readFile(join(root,'input.tif'))), digest(bytes))
    await writeFile(join(evidence,'pid-lifecycle.json'), JSON.stringify({records,sourceUnchanged:true,privateDirectoriesRemoved:true},null,2)+'\n')
  } finally { await ctx.fiber.dispose(); await rm(root,{recursive:true,force:true}) }
})

test('real Loader consumes packed profile and bundle patch by installed package name and measures independent oracles', {timeout:60000}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'raster-loader-'))
  const ctx = new Context()
  try {
    await services(ctx)
    const profile = JSON.parse(await readFile(join(payload,'examples/profile.json'),'utf8'))
    assert.deepEqual(profile.dsh.profile.bundles, ['@deepseek-ai/dsh-gis-raster-io'])
    const manifest = JSON.parse(await readFile(join(payload,'package.json'),'utf8'))
    const patch = yaml.load(await readFile(join(payload,manifest.dsh.bundle.patch),'utf8'), {schema:entryListSchema})
    assert.equal(patch.length,1); assert.equal(patch[0].disabled,true); assert.equal(patch[0].name,profile.dsh.profile.bundles[0])
    const oracleRoot = process.env.GIS_TEST_ORACLE_ROOT
    if (!oracleRoot) throw new Error('Independent oracle root required')
    // Deployment enables the disabled bundle entry with explicit host settings.
    const config = configFor(oracleRoot)
    const filename = join(root,'cordis.yml')
    await writeFile(filename,yaml.dump([{...patch[0],disabled:false,config}]))
    await ctx.plugin(Loader, {baseUrl:pathToFileURL(join(payload,'package.json')).href})
    ctx.loader.builtins.include = Include
    const imports = []
    ctx.loader.internal = {version:'v2', async import(specifier) {
      imports.push(specifier)
      // Resolve the installed package through Node, never substitute a source module.
      return import(specifier)
    }}
    await ctx.loader.create({name:'cordis:include',config:{path:pathToFileURL(filename).href}})
    await ctx.loader.await()
    assert.deepEqual(imports, ['@deepseek-ai/dsh-gis-raster-io'])
    assert.equal(ctx.tools.schemas().filter(t=>t.name==='raster.inspect').length,1)
    const publicOracle = JSON.parse(await readFile(join(oracleRoot,'oracle.json'),'utf8'))
    const operation = JSON.parse(await readFile(join(oracleRoot,'operational/oracle.json'),'utf8'))
    const records = []
    for (const {input,cwd,expected} of [{input:'byte.tif',cwd:oracleRoot,expected:publicOracle}, ...operation.records.map(expected=>({input:expected.input,cwd:join(oracleRoot,'operational'),expected}))]) {
      const before = digest(await readFile(join(cwd,input)))
      const result = await caller(ctx,cwd)({input})
      assert.equal(result.isError,false,JSON.stringify({input,result}))
      const value = result.value
      for (const key of ['width','height','bandCount','driver','transform','bounds']) if (expected[key] !== undefined) assert.deepEqual(value[key],Array.isArray(expected[key]) ? expected[key].map(v => v === 0 ? 0 : v) : expected[key],key)
      if (expected.bands) for (const [i,band] of expected.bands.entries()) { assert.equal(value.bands[i].dataType,band.dataType); assert.equal(value.bands[i].noData,band.noData) }
      for (const file of value.files) assert.equal(file.sha256,digest(await readFile(join(cwd,file.path))))
      assert.equal(value.files[0].sha256,before)
      assert.equal(digest(await readFile(join(cwd,input))),before)
      records.push({input,sourceUnchanged:true,descriptor:value})
    }
    const tools = ctx.tools
    await ctx.fiber.dispose()
    assert.ok(!tools.schemas().some(t=>t.name==='raster.inspect'))
    await writeFile(join(evidence,'loader-oracles.json'),JSON.stringify({imports,resolved:import.meta.resolve('@deepseek-ai/dsh-gis-raster-io'),profile,patch,records},null,2)+'\n')
  } finally {await ctx.fiber.dispose(); await rm(root,{recursive:true,force:true})}
})
