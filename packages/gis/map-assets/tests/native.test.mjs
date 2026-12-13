/** Exercise the packed Maki asset tool through the DSH Loader and native executor. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readlinkSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-map-assets'
const tool = 'map.assets.import_maki'
const sha = value => createHash('sha256').update(value).digest('hex')
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const write = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
const workspace = resolve('workspace')
const runs = join(workspace, 'runs')
const scope = process.cwd()
const { inputs, symbols } = read('fixture.json')
const oracle = read('control-oracle.json')
const report = { status: 'FAIL', loaded: import.meta.resolve(pkg), refusals: [], checks: {} }

function proc(pid, file, reader = readFileSync) {
  try { return reader('/proc/' + pid + '/' + file, 'utf8') }
  catch (error) {
    if (['ENOENT', 'ESRCH', 'EACCES'].includes(error.code)) return ''
    throw error
  }
}

function descendants(parent) {
  const children = proc(parent, 'task/' + parent + '/children').trim().split(/\s+/u).filter(Boolean)
  return children.flatMap(pid => [pid, ...descendants(pid)])
}

test('packed Maki asset tool imports selected and complete collections and cleans up', async t => {
  const hashes = () => Object.fromEntries(inputs.map(asset => [asset.path, sha(readFileSync(join(workspace, asset.path)))]))
  mkdirSync(join(workspace, 'assets', 'changed'))
  writeFileSync(join(workspace, inputs[1].path), 'invalid archive bytes')
  const before = hashes()
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo'])
  const profile = resolve('cordis.test.yml')
  write(profile, [
    { id: 'session', name: '@deepseek-ai/dsh-session' },
    { id: 'projection', name: '@deepseek-ai/dsh-session-projection' },
    { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt' },
    { id: 'tools', name: '@deepseek-ai/dsh-tools' },
    { id: 'executor', name: '@deepseek-ai/dsh-tool-executor-native' },
    { id: 'subprocess', name: '@deepseek-ai/dsh-subprocess-local' },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { mode: 'workspace-write', workspaceRoot: workspace } },
    { id: 'gis-map-assets', name: pkg, required: true, config: { workspaceRoot: workspace, inputs } },
  ])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_MAP_ASSETS_REPORT, report)
  })
  ctx = await boot('gis-map-assets-native', profile, undefined, undefined, pathToFileURL(scope + '/').href)
  const gis = Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name), [pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry => entry.name), [tool])
  report.checks.registration = tool
  const agent = (id, cwd) => {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const current = agent('maki-session', workspace)
  const outside = agent('outside-session', scope)
  const readOnly = agent('readonly-session', workspace)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  const request = (output = 'unexpected', chosen = symbols) => ({
    input: inputs[0].path, symbols: chosen, output: 'runs/' + output,
  })
  let sequence = 0
  const call = async (args, who = current, signal = new AbortController().signal) => {
    const id = 'test-' + ++sequence
    const { results } = await ctx.tools.execute({ agent: who, signal, calls: [
      { type: 'tool-call', name: tool, arguments: JSON.stringify(args), id },
    ] })
    assert.equal(results.length, 1)
    return { result: results[0].result, id }
  }
  async function refuse(label, code, args, who, signal) {
    const { result } = await call(args, who, signal)
    assert.equal(result.isError, true, JSON.stringify(result))
    assert.match(JSON.stringify(result.content), new RegExp(code, 'i'))
    assert.equal(result.value, undefined)
    report.refusals.push({ label, code })
  }
  await refuse('unapproved file', 'PATH_DENIED', { ...request(), input: 'assets/unknown/' + basename(inputs[0].path) })
  await refuse('wrong workspace', 'PATH_DENIED', request(), outside)
  await refuse('read-only Session', 'PATH_DENIED', request(), readOnly)
  await refuse('missing runs', 'PATH_DENIED', request())
  const outsideRuns = join(scope, 'outside-runs')
  mkdirSync(outsideRuns)
  symlinkSync(outsideRuns, runs)
  await refuse('linked runs', 'PATH_DENIED', request())
  assert.deepEqual(readdirSync(outsideRuns), [])
  unlinkSync(runs)
  mkdirSync(runs)
  const path = join(workspace, inputs[0].path)
  const held = join(workspace, 'assets/held.tgz')
  renameSync(path, held)
  symlinkSync(held, path)
  try { await refuse('linked source', 'PATH_DENIED', request()) }
  finally { unlinkSync(path); renameSync(held, path) }
  await refuse('input traversal', 'INVALID_REQUEST', { ...request(), input: 'assets/../' + basename(path) })
  await refuse('wrong format', 'INVALID_REQUEST', { ...request(), input: 'assets/file.tif' })
  await refuse('absolute path', 'INVALID_REQUEST', { ...request(), input: path })
  await refuse('output traversal', 'INVALID_REQUEST', request('../../outside'))
  await refuse('duplicate symbol', 'INVALID_REQUEST', request('unexpected', ['airport', 'airport']))
  await refuse('symbol traversal', 'INVALID_REQUEST', request('unexpected', ['../airport']))
  await refuse('empty explicit selection', 'INVALID_REQUEST', request('unexpected', []))
  await refuse('unknown well-formed symbol', 'UNKNOWN_SYMBOL', request('unexpected', ['not-a-maki-symbol']))
  await refuse('changed archive', 'INPUT_CHANGED', { ...request(), input: inputs[1].path })
  assert.deepEqual(readdirSync(runs), [])

  const abort = new AbortController()
  const original = ctx.subprocess.spawn.bind(ctx.subprocess)
  let exit, watch, worker
  ctx.subprocess.spawn = spec => {
    const handle = original(spec)
    if (spec.argv[0] === '/usr/bin/bwrap') {
      exit = handle.waitForExit()
      watch = (async () => {
        const deadline = Date.now() + 2000
        while (Date.now() < deadline) {
          for (const pid of descendants(process.pid)) {
            const exe = basename(proc(pid, 'exe', readlinkSync))
            const state = proc(pid, 'status').match(/^State:\s+(\S)/mu)?.[1]
            if (exe === 'python3.14' && state && state !== 'Z') {
              worker = { pid: Number(pid), exe, state }
              abort.abort()
              return
            }
          }
          await delay(1)
        }
      })()
    }
    return handle
  }
  try {
    await refuse('running worker cancellation', 'CANCELLED|aborted', request('cancelled'), current, abort.signal)
    await watch
    assert(worker && abort.signal.aborted && exit && await exit)
    assert.equal(proc(worker.pid, 'status'), '')
    report.checks.cancelledWorkerExited = true
    report.checks.activeWorker = worker
  } finally {
    ctx.subprocess.spawn = original
  }
  assert.deepEqual(readdirSync(runs), [])
  assert(!readdirSync(tmpdir()).some(name => name.startsWith('gis-map-assets-')))

  async function verify(args, identifiers) {
    const { result, id } = await call(args)
    assert.equal(result.isError, false, JSON.stringify(result))
    const value = result.value
    assert.equal(value.collection, '@mapbox/maki')
    assert.equal(value.version, '8.2.0')
    assert.equal(value.license, 'CC0-1.0')
    assert.equal(value.standardStatus, 'UNASSESSED')
    assert.equal(value.width, 15)
    assert.equal(value.height, 15)
    assert.equal(value.availableSymbols, 215)
    assert.equal(value.importedSymbols, identifiers.length)
    assert.deepEqual(value.symbols, identifiers)
    const manifest = read(join(workspace, value.manifestRef))
    assert.equal(manifest.schema_id, 'gis-harness/maki-asset-manifest@1.0')
    assert.deepEqual(manifest.assets.map(row => row.id), identifiers)
    for (const asset of manifest.assets) {
      assert.equal(asset.sha256, oracle.assets[asset.id])
      assert.equal(asset.standardRef, null)
      assert.equal(asset.jurisdiction, null)
    }
    const receipt = read(join(workspace, value.receiptRef))
    assert.equal(receipt.schema_id, 'gis-harness/maki-import-receipt@1.0')
    assert.equal(receipt.sessionId, current.id)
    assert.equal(receipt.callId, id)
    assert.deepEqual(receipt.parameters, args)
    assert.equal(receipt.execution.state, 'completed')
    assert.equal(receipt.execution.exitCode, 0)
    assert.equal(receipt.input.sha256, before[args.input])
    assert.equal(receipt.input.licenseSha256, oracle.license)
    assert.deepEqual(Object.keys(receipt.outputs).sort(), ['LICENSE.txt', 'manifest.json', ...identifiers.map(name => name + '.svg')].sort())
    for (const [file, info] of Object.entries(receipt.outputs)) {
      const bytes = readFileSync(join(workspace, args.output, file))
      assert.deepEqual(info, { bytes: bytes.length, sha256: sha(bytes) })
    }
    assert.equal(sha(readFileSync(join(workspace, value.licenseRef))), oracle.license)
    report.checks[basename(args.output)] = value
  }
  await verify(request('symbols'), [...symbols].sort())
  const { symbols: omitted, ...all } = request('full')
  assert.equal(omitted, symbols)
  await verify(all, Object.keys(oracle.assets).sort())
  const published = readFileSync(join(runs, 'symbols', 'receipt.json'))
  await refuse('preserve existing result', 'OUTPUT_CONFLICT', request('symbols'))
  assert(readFileSync(join(runs, 'symbols', 'receipt.json')).equals(published))
  assert.deepEqual(hashes(), before)
  assert.deepEqual(readdirSync(runs).sort(), ['full', 'symbols'])
  assert(!readdirSync(tmpdir()).some(name => name.startsWith('gis-map-assets-')))
  report.checks.sourceHashes = before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  report.checks.disposed = true
  report.status = 'PASS'
})
