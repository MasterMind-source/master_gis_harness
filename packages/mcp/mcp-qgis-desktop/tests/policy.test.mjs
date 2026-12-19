import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import * as Native from '@deepseek-ai/dsh-tool-executor-native'
import { defineContentToolFixture, executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { apply, ExclusiveRoutes, mountIngestion, mountRoutePolicy, schemaPin } from '../src/index.ts'

const inspect = 'mcp__qgis__inspect'
const write = 'mcp__qgis__write'
const signal = new AbortController().signal
const inputSchema = { type: 'object', properties: {}, additionalProperties: false }
const schemaSha256 = schemaPin({ inputSchema })
const passthrough = (_name, _args, _execution, call) => call()

async function until(check) {
  const expires = Date.now() + 5000
  while (!await check()) {
    if (Date.now() > expires) assert.fail('timed out waiting for MCP lifecycle')
    await delay(15)
  }
}

async function fixture(t, { initial = 'healthy', directory, backend, execute = passthrough, routeRevisions, unconfigured = false, strict = true, collision = false } = {}) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(Native)
  const folder = directory ?? await mkdtemp(join(tmpdir(), 'qgis-policy-'))
  t.after(async () => {
    await ctx.fiber.dispose()
    if (!directory) await rm(folder, { recursive: true, force: true })
  })
  if (collision) ctx.tools.register(defineContentToolFixture({
    name: write, description: 'Foreign registration', parameters: {}, execute: async () => [],
  }))
  const mode = value => writeFile(join(folder, 'mode'), value)
  await mode(initial)
  const agent = { id: 'test-agent', ctx, session: { id: 'test-agent' } }
  if (!unconfigured && !routeRevisions) {
    const routes = new ExclusiveRoutes()
    const key = { task: 'fixture', capability: 'desktop', target: folder }
    const revision = routes.select(key, { provider: 'mcp', write: true })
    routeRevisions = { inspect: revision, write: revision }
    mountRoutePolicy(ctx, routes, [inspect, write].map(name => ({
      key, name, sessionId: agent.session.id, provider: 'mcp', write: name === write && execute === passthrough, matchesTarget: () => true,
    })))
  }
  const mount = () => apply(ctx, {
    policy: {
      tools: {
        inspect: { description: 'Inspect project', schemaSha256 },
        write: { description: 'Write project', schemaSha256 },
      },
      resources: [],
      instructions: { allowSystemPrompt: false },
    },
    server: {
      transport: 'stdio', serverName: 'qgis', command: process.execPath,
      args: [fileURLToPath(new URL('./server.mjs', import.meta.url)), folder, ...backend ? [backend] : []],
      cwd: folder, env: {}, toolCallTimeoutMs: 10000, failOnStartupError: strict,
      reconnect: { initialDelayMs: 100, maxDelayMs: 100, maxAttempts: 2 },
    },
    execute, routeRevisions,
  })
  const invoke = (name, extra = {}) => executeToolFixture(ctx, {
    callId: ToolCallId(crypto.randomUUID()), name, arguments: {}, signal, agent, ...extra,
  })
  const snapshot = () => ctx.tools.resolve({ agent, modelSelection: { provider: 'unused', model: 'unused' }, signal })
  const exists = name => existsSync(join(folder, name))
  const listed = async value => exists('listed') && await readFile(join(folder, 'listed'), 'utf8') === value
  return { ctx, mount, mode, invoke, agent, snapshot, exists, listed, release: name => writeFile(join(folder, name), '') }
}

test('declared MCP tools with no configured route are denied before reaching the endpoint', async t => {
  const f = await fixture(t, { unconfigured: true })
  await f.mount()
  assert.equal(f.ctx.get('gisMcpInventory').revision(inspect), null)
  const result = await f.invoke(inspect)
  assert.equal(result.isError, true)
  assert.match(JSON.stringify(result), /ROUTE_DENIED/)
  assert.equal(f.exists('entered-inspect'), false)
})

test('a initial schema mismatch rejects and registers no tools', async t => {
  const f = await fixture(t, { initial: 'drift' })
  await assert.rejects(f.mount(), /initial connection/)
  assert.deepEqual(f.ctx.tools.schemas(), [])
})

test('b reconnection with drift revokes the previous inventory', async t => {
  const f = await fixture(t)
  await f.mount()
  assert.ok(f.ctx.tools.get(inspect))
  await f.mode('restart')
  await until(() => !f.ctx.tools.get(inspect))
  await f.mode('drift')
  await until(() => f.listed('drift'))
  assert.deepEqual(f.ctx.tools.schemas(), [])
})

test('c list change with schema drift revokes both tools', async t => {
  const f = await fixture(t)
  await f.mount()
  assert.deepEqual(f.ctx.tools.schemas().map(s => s.description), ['Inspect project', 'Write project'])
  await f.mode('drift')
  await until(() => f.listed('drift'))
  assert.deepEqual(f.ctx.tools.schemas(), [])
})

test('d a refresh failure invalidates snapshot execution', async t => {
  const f = await fixture(t)
  await f.mount()
  const toolSet = await f.snapshot()
  t.after(() => toolSet.dispose())
  const admitted = toolSet.view(f.agent)
  assert.ok(admitted.get(inspect))
  const pipeline = new ToolExecutionPipeline(f.ctx, { get: name => admitted.get(name) })
  const prepared = await pipeline.prepare({
    callId: ToolCallId('retained-step'), name: inspect, signal, arguments: {}, agent: f.agent, toolSet,
  })
  assert.equal(prepared.kind, 'dispatch')
  await f.mode('failure')
  await until(() => f.listed('failure'))
  assert.equal((await f.invoke(inspect, { agent: f.agent, toolSet })).isError, true)
  const result = await pipeline.dispatch(prepared.exec)
  assert.equal(result.result.isError, true)
  assert.match(JSON.stringify(result), /generation revoked/)
  assert.equal(f.exists('entered-inspect'), false)
})

test('e a call during inventory replacement fails closed', async t => {
  const f = await fixture(t)
  await f.mount()
  const toolSet = await f.snapshot()
  t.after(() => toolSet.dispose())
  await f.mode('hold')
  await until(() => f.listed('hold'))
  assert.equal((await f.invoke(inspect, { agent: f.agent, toolSet })).isError, true)
  assert.equal(f.exists('entered-inspect'), false)
  await f.release('list-release')
  await until(() => f.ctx.tools.get(inspect))
  assert.equal((await f.invoke(inspect)).isError, false)
  assert.equal((await f.invoke(inspect, { agent: f.agent, toolSet })).isError, true)
})

test('f registration conflict rolls back every connector-owned tool', async t => {
  const f = await fixture(t, { collision: true })
  await assert.rejects(f.mount(), /initial connection/)
  assert.deepEqual(f.ctx.tools.schemas().map(s => s.description), ['Foreign registration'])
})

test('g route revocation reports UNKNOWN_OUTCOME for an in-flight write', async t => {
  const routes = new ExclusiveRoutes()
  const key = { task: 'test', capability: 'write', target: 'project' }
  const revision = routes.select(key, { provider: 'mcp', write: true })
  const f = await fixture(t, { execute: (_name, _args, _execution, call) => routes.execute(key, 'mcp', revision, 'token', call) })
  await f.mount()
  await f.mode('hold-call')
  await until(() => f.listed('hold-call') && f.ctx.tools.get(write))
  const result = f.invoke(write)
  await until(() => f.exists('entered-write'))
  const native = routes.select(key, { provider: 'native', write: true })
  await assert.rejects(routes.execute(key, 'native', native, 'native-token', async () => {}), /write blocked/)
  await f.release('call-release')
  assert.match(JSON.stringify(await result), /UNKNOWN_OUTCOME/)
  await assert.rejects(routes.execute(key, 'native', native, 'native-token', async () => {}), /write blocked/)
  routes.reconcile(key.target, 'token')
  await assert.rejects(routes.execute(key, 'native', native, 'token', async () => {}), /token rejected/)
  await routes.execute(key, 'native', native, 'native-token', async () => {})
})

test('an MCP failure response keeps the target blocked until reconciliation', async t => {
  const routes = new ExclusiveRoutes()
  const key = { task: 'test', capability: 'write', target: 'project' }
  const revision = routes.select(key, { provider: 'mcp', write: true })
  const f = await fixture(t, { initial: 'write-error',
    execute: (_name, _args, execution, call) => routes.execute(key, 'mcp', revision, execution.callId, call) })
  await f.mount()
  assert.match(JSON.stringify(await f.invoke(write, { callId: ToolCallId('first-write') })), /UNKNOWN_OUTCOME/)
  assert.match(JSON.stringify(await f.invoke(write, { callId: ToolCallId('other-write') })), /write blocked/)
})

test('E5 inspects and writes a real QGIS project over the MCP transport', {
  skip: !process.env.GIS_E5_DIRECTORY,
}, async t => {
  const directory = process.env.GIS_E5_DIRECTORY
  const routes = new ExclusiveRoutes()
  const key = { task: 'e5', capability: 'project-edit', target: join(directory, 'pilot.qgz') }
  const revision = routes.select(key, { provider: 'mcp', write: true })
  const token = 'e5-write'
  const f = await fixture(t, {
    directory, backend: join(directory, 'qgis_backend.py'),
    routeRevisions: { inspect: revision, write: revision },
  })
  const { default: SessionStore } = await import('../../../core/session/lib/index.js')
  const { default: SessionProjections } = await import('../../../session/session-projection/lib/index.js')
  const { default: LocalSubprocess } = await import('../../../subprocess/subprocess-local/lib/index.js')
  const { default: SandboxPolicy } = await import('../../../sandbox/sandbox-policy/lib/index.js')
  const { default: GisDataPreview } = await import('../../../gis/data-preview/lib/index.js')
  const persistence = await import('../../../session/session-persistence-jsonl/lib/index.js')
  const nativeProvider = await import('../../../gis/ext-qgis-processing/lib/index.js')
  const executable = '/usr/bin/qgis_process'
  const sid = 'e5-route'
  const nativeName = 'gis_ext_qgis_processing.run'
  const nativeArgs = { algorithmId: 'native:centroids', input: 'source.gpkg', layer: 'source',
    allParts: false, output: 'native-centroids.gpkg' }
  await f.ctx.plugin(SessionProjections)
  await f.ctx.plugin(SessionStore)
  const session = f.ctx.sessions.create(sid, { meta: { cwd: directory } })
  const agent = { id: sid, session, ctx: f.ctx }
  await f.ctx.plugin(LocalSubprocess)
  await f.ctx.plugin(SandboxPolicy, { workspaceRoot: directory, mode: 'workspace-write' })
  await f.ctx.plugin(persistence, { root: join(directory, 'sessions'), compression: 'none' })
  mountRoutePolicy(f.ctx, routes, [{
    name: nativeName, sessionId: sid, key, provider: 'native', write: true,
    matchesTarget: args => args.input === 'source.gpkg' && args.layer === 'source' && args.output === 'native-centroids.gpkg',
  }, ...[inspect, write].map(name => ({
    name, sessionId: sid, key, provider: 'mcp', write: name === write,
    matchesTarget: args => Object.keys(args).length === 0,
  }))])
  await f.ctx.plugin(nativeProvider, { workspaceRoot: directory, executable, python: '/usr/bin/python3',
    bubblewrap: '/usr/bin/bwrap', backendVersion: '3.44.12-Solothurn',
    executableSha256: createHash('sha256').update(await readFile(executable)).digest('hex') })
  await f.mount()
  const invokeNative = args => executeToolFixture(f.ctx, {
    agent, callId: ToolCallId(crypto.randomUUID()), name: nativeName, arguments: args, signal,
  })
  async function project(name) {
    const result = await f.invoke(name, { agent, ...name === write ? { callId: ToolCallId(token) } : {} })
    assert.equal(result.isError, false, JSON.stringify(result))
    return JSON.parse(result.content[0].text)
  }
  const before = await project(inspect)
  assert.deepEqual(before.layers, { source: 1 })
  assert.equal(before.crs, 'EPSG:3857')
  assert.match(JSON.stringify(await invokeNative(nativeArgs)), /ROUTE_DENIED/)
  assert.equal(existsSync(join(directory, nativeArgs.output)), false)
  const receipt = await project(write)
  assert.match(receipt.sha256, /^[a-f0-9]{64}$/u)
  assert.deepEqual(receipt.layers, { source: 1, centroids: 1 })
  assert.deepEqual(await project(inspect), receipt)
  assert.match(JSON.stringify(await f.invoke(write, { agent, callId: ToolCallId(token) })), /token rejected/)
  const next = routes.select(key, { provider: 'native', write: true })
  assert.equal(next, revision + 1)
  assert.match(JSON.stringify(await f.invoke(write, { agent })), /route denied/)
  assert.match(JSON.stringify(await invokeNative({ ...nativeArgs, layer: 'unapproved' })), /execution route denied/)
  const native = await invokeNative(nativeArgs)
  assert.equal(native.isError, false, JSON.stringify(native))
  assert.equal(native.value.output.featureCount, 1)

  const external = join(directory, 'intake')
  await mkdir(external)
  const source = join(external, 'received.gpkg')
  await copyFile(join(directory, 'centroids.gpkg'), source)
  mountIngestion(f.ctx, { source, sha256: receipt.sha256, workspace: directory, sessionId: sid, maxBytes: 1048576 })
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  const call = { type: 'tool-call', id: ToolCallId('e5-ingest'), name: 'gis.artifact.ingest', arguments: '{}' }
  session.append('assistant/message', {
    turn: 1, step: 1, stream: [],
    message: createAssistantMessage({ content: [call], source: { provider: 'offline-fixture', model: 'offline-fixture' } }),
  }, { surfaceOp: 'append' })
  const batch = await f.ctx.tools.execute({ agent, signal, log: { turn: 1, step: 1 }, calls: [call] })
  const imported = batch.results[0].result
  assert.equal(imported.isError, false, JSON.stringify(imported))
  assert.equal(imported.value.output.sha256, receipt.sha256)
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const log = await f.ctx.sessionPersistence.create(session.header)
  try { await log.append(session.snapshotEvents()) } finally { await log.close() }
  const preview = new GisDataPreview(f.ctx, { workspaceRoot: directory, python: '/usr/bin/python3' })
  const readback = await preview.inspect({ sessionId: sid, workspaceRoot: directory }, 'received.gpkg', { kind: 'metadata' }, signal)
  assert.equal(readback.ok, true, JSON.stringify(readback))
  assert.equal(readback.value.schemaVersion, 2)
  assert.equal(readback.value.sha256, receipt.sha256)
  assert.equal(readback.value.source.verified, true, JSON.stringify(readback))
  assert.equal(readback.value.source.callId, call.id)
  assert.equal(readback.value.source.recordedHash, receipt.sha256)
  assert.equal(readback.value.scienceStatus, 'VERIFIED')
  await writeFile(join(directory, 'mcp-project-readback.json'),
    JSON.stringify({ before, receipt, revision, next, native: native.value, imported: imported.value, readback }, null, 2) + '\n')
})
