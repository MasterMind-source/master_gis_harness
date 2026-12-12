import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { PluginPackages } from '@deepseek-ai/dsh-app-boot'

const name = '@deepseek-ai/dsh-gis-ext-postgis'
const tool = 'gis_ext_postgis.query'
const workspace = resolve('workspace')
const runs = join(workspace, 'runs')
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const archive = process.env.GIS_POSTGIS_ARCHIVE
const fixture = json(join(archive, 'fixture-identity.json'))
const peer = join(archive, 'cluster-peer.sh')
const request = { queryId: 'points_within_radius_v1', datasetRef: 'manhattan', center: fixture.realCenter,
  srid: 26918, radiusM: 150, limit: 25, output: 'manhattan' }
const boundary = { ...request, center: fixture.controlCenter, radiusM: 5, limit: 10, output: 'boundary' }

function sql(role, statement) {
  return execFileSync('/usr/bin/bash', [peer, role, '-c', statement], { encoding: 'utf8', timeout: 6000, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function admin(statement) {
  return sql('fixture_admin', statement)
}

async function withTableLock(run) {
  const holder = spawn('/usr/bin/bash', [peer, 'fixture_admin'], { stdio: ['pipe', 'pipe', 'pipe'] })
  const closed = once(holder, 'close')
  const lines = createInterface({ input: holder.stdout })
  try {
    const ready = once(lines, 'line', { signal: AbortSignal.timeout(3000) })
    holder.stdin.write("BEGIN; LOCK TABLE gis_approved.points_v1 IN ACCESS EXCLUSIVE MODE; SELECT 'held';\n")
    assert.deepEqual(await ready, ['held'])
    return await run()
  } finally {
    if (!holder.stdin.destroyed) holder.stdin.end('ROLLBACK;\n')
    const [code] = await closed
    assert.equal(code, 0)
    lines.close()
  }
}

test('the release archive serves the bounded radius query in a standalone native Session', async t => {
  const ctx = new Context()
  const report = { status: 'FAIL', module: import.meta.resolve(name), checks: [], refusals: [] }
  t.after(async () => {
    await ctx.fiber.dispose()
    writeFileSync(process.env.GIS_POSTGIS_HOST_REPORT, JSON.stringify(report, null, 2) + '\n')
  })
  mkdirSync(runs, { recursive: true })
  mkdirSync('outside')
  symlinkSync(resolve('outside'), join(runs, 'existing'))
  const config = {
    workspaceRoot: workspace, socketPath: process.env.GIS_POSTGIS_SOCKET, connectionRef: 'local-fixture',
    datasetRef: 'manhattan', datasetRevision: fixture.revision, datasetSha256: fixture.projectedRowsSha256,
    relationOid: Number(process.env.GIS_POSTGIS_TABLE_OID), timeoutMs: 9000,
  }
  const entries = [
    { id: 'session', name: '@deepseek-ai/dsh-session' },
    { id: 'session-projection', name: '@deepseek-ai/dsh-session-projection' },
    { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt' },
    { id: 'tools', name: '@deepseek-ai/dsh-tools' },
    { id: 'executor', name: '@deepseek-ai/dsh-tool-executor-native' },
    { id: 'subprocess', name: '@deepseek-ai/dsh-subprocess-local' },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { workspaceRoot: workspace, mode: 'workspace-write' } },
    { id: 'gis-ext-postgis', name, config },
  ]
  ctx.baseUrl = pathToFileURL(process.cwd() + '/').href
  await ctx.plugin(Loader)
  await ctx.plugin(PluginPackages)
  ctx.loader.builtins.include = Include
  const profile = resolve('cordis.test.yml')
  writeFileSync(profile, JSON.stringify(entries))
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(profile).href } })
  await ctx.loader.await()
  await Promise.all([...ctx.loader.entries()].filter(entry => entry.fiber).map(entry => entry.fiber.await()))
  const gis = [...ctx.loader.entries()].filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name), [name])
  report.schemas = ctx.tools.schemas()
  report.nativeEntries = entries.map(entry => entry.name)
  assert.deepEqual(report.schemas.map(item => item.name), [tool])

  function agent(id, cwd) {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const approved = agent('postgis-fixture', workspace)
  const foreign = agent('postgis-foreign', resolve('outside'))
  const readOnly = agent('postgis-readonly', workspace)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  let seq = 0
  async function call(args, who = approved, signal = new AbortController().signal) {
    const { results } = await ctx.tools.execute({
      agent: who, signal, calls: [{ type: 'tool-call', id: 'query-' + (++seq), name: tool, arguments: JSON.stringify(args) }],
    })
    assert.equal(results.length, 1)
    return results[0].result
  }
  async function refuse(code, args, who = approved, signal) {
    const result = await call(args, who, signal)
    assert.equal(result.isError, true, JSON.stringify(result))
    assert.equal(result.value, undefined)
    const content = JSON.stringify(result.content)
    assert.match(content, new RegExp(code))
    for (const privateValue of [workspace, tmpdir(), config.socketPath, 'fixture-secret']) assert(!content.includes(privateValue))
    report.refusals.push({ output: args.output, content })
  }
  async function accept(args) {
    const result = await call(args)
    assert.equal(result.isError, false, JSON.stringify(result))
    const value = result.value
    assert.equal(value.qc, 'PASS')
    const saved = readFileSync(join(workspace, value.output))
    const receiptBytes = readFileSync(join(workspace, value.receipt))
    assert.equal(sha(saved), value.outputSha256)
    assert.equal(sha(receiptBytes), value.receiptSha256)
    const artifact = JSON.parse(saved)
    const receipt = JSON.parse(receiptBytes)
    assert.deepEqual(artifact, { schemaVersion: 1, matchedIds: value.matchedIds, returnedCount: value.returnedCount, truncated: value.truncated })
    assert.equal(receipt.artifact.sha256, value.outputSha256)
    assert.equal(receipt.snapshot.rollbackConfirmed, true)
    assert.equal(receipt.orderedPointsSha256, fixture.projectedRowsSha256)
    assert.equal(receipt.relationOid, config.relationOid)
    assert.equal(receipt.sessionId, approved.id)
    assert.equal(receipt.callId, value.callId)
    assert.deepEqual(readdirSync(join(runs, args.output)).sort(), ['matches.json','receipt.json'])
    assert(!receiptBytes.includes(config.socketPath))
    return { value, request: { center: args.center, radiusM: args.radiusM, limit: args.limit } }
  }

  report.manhattan = await accept(request)
  assert.equal(report.manhattan.value.returnedCount, 25)
  assert.equal(report.manhattan.value.truncated, true)
  report.boundary = await accept(boundary)
  assert.deepEqual(report.boundary.value.matchedIds, ['9007199254740993','9007199254740994','9223372036854775807'])
  report.empty = await accept({ ...boundary, center: [510000,4500000], output: 'empty' })
  assert.deepEqual(report.empty.value.matchedIds, [])
  report.checks.push('real points, explicit truncation, inclusive radius, stable signed bigint IDs and valid empty result')

  for (const [code, overrides] of [
    ['points_within_radius_v1', {queryId:'sql'}], ['DATASET_NOT_APPROVED',{datasetRef:'withheld'}],
    ['INVALID_ARGUMENT',{datasetRef:"x'--"}], ['26918',{srid:4326}], ['INVALID_ARGUMENT',{center:[500000]}],
    ['INVALID_ARGUMENT',{radiusM:0}], ['INVALID_ARGUMENT',{radiusM:10001}], ['INVALID_ARGUMENT',{limit:1001}],
    ['INVALID_ARGUMENT',{output:'../escape'}], ['INVALID_ARGUMENT',{output:'https://example.invalid/x'}],
    ['INVALID_ARGUMENT',{sql:'SELECT fixture_secret'}], ['INVALID_ARGUMENT',{host:'example.invalid'}],
    ['OUTPUT_EXISTS',{output:'existing'}], ['OUTPUT_EXISTS',{output:'manhattan'}],
  ]) await refuse(code, { ...request, ...overrides })
  await refuse('PATH_DENIED', { ...request, output:'foreign' }, foreign)
  await refuse('PATH_DENIED', { ...request, output:'readonly' }, readOnly)

  const blocked = [
    "SELECT note FROM gis_approved.withheld",
    "INSERT INTO gis_approved.points_v1(feature_id) VALUES (99)",
    "CREATE TEMP TABLE forbidden(x integer)", "CREATE SCHEMA forbidden",
    "SET ROLE fixture_admin", "SELECT gis_postgis.ST_Buffer(geom,10) FROM gis_approved.points_v1",
  ]
  for (const statement of blocked) assert.throws(() => sql('gis_points_reader', statement), /permission denied/i)
  report.roleDenials = blocked.length

  admin("GRANT EXECUTE ON FUNCTION gis_postgis.ST_Buffer(gis_postgis.geometry,double precision,text) TO gis_points_reader")
  try { await refuse('AUTHORIZATION_DENIED', { ...boundary, output: 'function-drift' }) }
  finally { admin("REVOKE EXECUTE ON FUNCTION gis_postgis.ST_Buffer(gis_postgis.geometry,double precision,text) FROM gis_points_reader") }
  admin("COMMENT ON TABLE gis_approved.points_v1 IS 'changed'")
  try { await refuse('DATASET_CHANGED', { ...boundary, output:'revision-drift' }) }
  finally { admin("COMMENT ON TABLE gis_approved.points_v1 IS 'manhattan-400-plus-controls-v1'") }
  admin("UPDATE gis_approved.points_v1 SET geom=gis_postgis.ST_SetSRID(gis_postgis.ST_MakePoint(500001,4500000),26918) WHERE feature_id=9007199254740993")
  try { await refuse('DATASET_CHANGED', { ...boundary, output:'content-drift' }) }
  finally { admin("UPDATE gis_approved.points_v1 SET geom=gis_postgis.ST_SetSRID(gis_postgis.ST_MakePoint(500000,4500000),26918) WHERE feature_id=9007199254740993") }
  report.checks.push('tool and input allowlist, effective scoped role, backend grant and dataset drift')

  const controller = new AbortController()
  const hasReader = "FROM pg_stat_activity WHERE application_name='dsh-gis-postgis'"
  await withTableLock(async () => {
    const result = refuse('CANCELLED', { ...boundary, output:'cancelled' }, approved, controller.signal)
    for (let attempt = 0; attempt < 20; attempt++) {
      if (admin("SELECT count(*) " + hasReader + " AND wait_event_type='Lock'") === '1') {
        report.observedBlockedQuery = true
        controller.abort()
        break
      }
      await setTimeout(15)
    }
    await result
    assert.equal(admin('SELECT count(*) ' + hasReader), '0')
  })
  assert.equal(report.observedBlockedQuery, true)
  await withTableLock(() => refuse('TIMEOUT', { ...boundary, output:'timed-out' }))
  assert.equal(admin('SELECT count(*) ' + hasReader), '0')
  assert(!existsSync(join(runs, 'cancelled')) && !existsSync(join(runs, 'timed-out')))
  report.cancellation = { blockingQueryObserved: true, rolledBackAndConnectionClosed: true, noOutput: true }

  const spawnNative = ctx.subprocess.spawn.bind(ctx.subprocess)
  ctx.subprocess.spawn = spec => {
    if (spec.argv[0] === '/usr/bin/mv') mkdirSync(join(runs, 'raced'))
    return spawnNative(spec)
  }
  try { await refuse('OUTPUT_EXISTS', { ...boundary, output:'raced' }) }
  finally { ctx.subprocess.spawn = spawnNative }
  assert.deepEqual(readdirSync(join(runs,'raced')), [])
  report.retry = await accept({ ...boundary, output:'retry' })
  assert(!readdirSync(tmpdir()).some(entry => entry.startsWith('gis-ext-postgis-')))
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  report.checks.push('actual blocked query cancelled and reaped, lock timeout, output contention, retry and unregistration')
  report.status = 'PASS'
})
