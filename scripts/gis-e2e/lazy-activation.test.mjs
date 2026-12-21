/** Keyless activation through compiled GIS profiles, the Loader and the native tool executor. */
import assert from 'node:assert/strict'
import { hash, randomUUID } from 'node:crypto'
import { globSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runProfile } from '../../apps/cli/lib/profile-boot.js'
import { SessionId } from '../../packages/core/session/lib/index.js'
import { LlmAdapter, createUserMessage } from '../../packages/llm/llm/lib/index.js'
import { createLaunchEnvironmentSnapshot } from '../../packages/util/launch-environment/lib/index.js'
import library from '../../lib/index.json' with { type: 'json' }

const selection = { provider: 'gis-offline', model: 'gis-offline' }
const control = 'gis_set_active_tools'
const terrain = 'terrain.derive'
const viewer = 'three_d.web.prepare_viewer'
const geoai = 'geoai.run_python'
const unavailable = /GIS thematic tool unavailable/u

async function withProfile(profile, variables, run) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'gis-lazy-profile-'))
  const workspace = join(root, 'workspace')
  const env = {
    DSH_HOME: join(root, 'home'),
    DSH_FS_READ_ROOTS: workspace,
    DSH_PERMISSION_MODE: 'workspace-write',
    DSH_TELEMETRY_DISABLED: '1',
    GIS_WORKSPACE_ROOT: workspace,
    GIS_ASSET_ROOT: undefined,
    GIS_ASSET_IMPORT_ROOT: undefined,
    GIS_IO_RUNTIME_MANIFEST: undefined,
    GIS_QGIS_PROCESSING_SHA256: undefined,
    GIS_AUTHORIZE_GEOAI_DEV: undefined,
    GIS_RESOURCE_BROKER_DB: join(root, 'broker.sqlite'),
    ...variables,
  }
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  const setEnv = values => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  const handles = []
  let ctx
  try {
    setEnv(env)
    await mkdir(workspace)
    const patch = join(root, 'test.yml')
    await writeFile(patch, JSON.stringify([{ id: 'web-runtime', config: { openBrowser: false, printUrl: false } }]))
    const environment = createLaunchEnvironmentSnapshot([])
    ;({ ctx } = await runProfile({ environment, profile, patchFiles: [patch],
      args: ['--host', '127.0.0.1', '--port', '0', '--no-open'] }))
    assert.ok(ctx.get('gisPluginActivation'), 'GIS plugin activation must start')
    assert.ok(ctx.tools.get('gis_discover_capabilities'), 'GIS context bridge must start')
    const addAgent = async () => {
      const handle = await ctx.agents.create({
        sessionId: SessionId(randomUUID()),
        meta: { cwd: workspace },
        agentOptions: selection,
        setup: scope => ctx.agentPresets.mount(scope).then(() => undefined),
      })
      handles.push(handle)
      return handle.agent
    }
    await run(ctx, addAgent)
  } finally {
    try {
      try { await Promise.all(handles.map(handle => handle.dispose())) }
      finally { await ctx?.fiber.dispose() }
    } finally {
      setEnv(previous)
      await rm(root, { recursive: true, force: true })
    }
  }
}

function toolCalls(ctx, agent) {
  const signal = AbortSignal.timeout(15_000)
  const resolve = () => ctx.tools.resolve({ agent, signal, modelSelection: selection })
  async function execute(toolSet, name, args) {
    const { results } = await ctx.tools.execute({ agent, signal, toolSet,
      calls: [{ type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(args) }] })
    return results[0].result
  }
  async function select(names) {
    const step = await resolve()
    try {
      const result = await execute(step, control, { names })
      assert.equal(result.isError, false, JSON.stringify(result.content))
      return result.value
    } finally { step.dispose() }
  }
  return { resolve, execute, select }
}

test('default gis-core loads zero library packages and exposes no developer service', { timeout: 30_000 }, async () => {
  assert.equal(library.domains.length, 88)
  const packageNames = new Set(library.domains.map(entry => entry.packageName))
  const root = new URL('../../packages/gis/', import.meta.url)
  const paths = globSync('*/package.json', { cwd: fileURLToPath(root) }).filter(path => {
    const { name } = JSON.parse(readFileSync(new URL(path, root), 'utf8'))
    return packageNames.has(name)
  })
  assert.equal(paths.length, packageNames.size)
  const prefixes = paths.map(path => new URL('./', new URL(path, root)).href)
  const loaded = new Set()
  const hook = registerHooks({
    load(url, context, next) {
      if (prefixes.some(prefix => url.startsWith(prefix))) loaded.add(url)
      return next(url, context)
    },
  })
  try {
    await withProfile('gis-core', {}, async (ctx, addAgent) => {
      const agent = await addAgent()
      for (const { tools } of library.domains) {
        for (const name of tools) assert.equal(ctx.tools.get(name, agent), undefined, name)
      }
      assert.equal(ctx.tools.get(control, agent), undefined)
      assert.equal(ctx.get('gisAgentPluginCreation'), undefined)
      assert.deepEqual([...loaded], [])
    })
  } finally { hook.deregister() }
})

test('terrain mounts for one Agent on the next model step and revocation drains its active call', { timeout: 30_000 }, async t => {
  await withProfile('gis-terrain-hydro', {}, async (ctx, addAgent) => {
    const requests = []
    class OfflineModel extends LlmAdapter {
      async resolveModel(provider, id) {
        return { provider, id, name: id, context: { contextWindow: 64_000 } }
      }
      async *stream(options) {
        if (options.purpose !== undefined) {
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        const first = requests.length === 0
        requests.push(options.tools.some(tool => tool.name === terrain))
        const block = first
          ? { type: 'tool-call', id: 'select-terrain', name: control, arguments: JSON.stringify({ names: [terrain] }) }
          : { type: 'text', text: 'Selection complete.' }
        yield { type: 'block-start', index: 0, blockType: block.type }
        yield { type: 'block-end', index: 0, block }
        yield { type: 'finish', reason: { kind: first ? 'tool-calls' : 'stop' } }
      }
    }
    ctx.llm.registerAdapter([selection.provider], new OfflineModel())
    const agent = await addAgent()
    const sibling = await addAgent()
    const first = toolCalls(ctx, agent)
    const second = toolCalls(ctx, sibling)
    const initial = await first.resolve()
    try {
      assert.equal(ctx.tools.get(terrain, agent), undefined)
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Select the terrain derivatives tool.' }],
        source: { kind: 'user' } }))
      await agent.whenIdle()
      assert.deepEqual(requests, [false, true])
      assert.equal(ctx.tools.executable(terrain, agent, initial), undefined)
      assert.equal(ctx.tools.get(terrain, sibling), undefined)
      assert.equal(ctx.tools.get(terrain), undefined)
    } finally { initial.dispose() }

    assert.deepEqual(await second.select([terrain]), { status: 'STAGED', active: [terrain] })
    const active = await first.resolve()
    const other = await second.resolve()
    try {
      assert.equal(active.exposure(terrain), 'activated')
      assert.equal(other.exposure(terrain), 'activated')
      assert.notEqual(ctx.tools.get(terrain, agent), ctx.tools.get(terrain, sibling))

      const started = Promise.withResolvers()
      let cleanup
      const start = ctx.jobs.start
      const observe = t.mock.method(ctx.jobs, 'start', function (job) {
        const id = start.call(this, job)
        if (job.kind === 'terrain' && job.owner === agent.session.id && !cleanup) {
          cleanup = ctx.serial('gis/revoke-thematic-tools', { agent })
          started.resolve()
        }
        return id
      })
      const args = { dem: 'missing.tif', operation: 'slope', output: 'slope.tif', vertical_unit_to_metre: 1 }
      const running = first.execute(active, terrain, args)
      try {
        const admitted = await Promise.race([started.promise.then(() => true), running.then(() => false)])
        if (!admitted) assert.fail(JSON.stringify(await running))
        assert.equal(active.exposure(terrain), 'deferred')
        assert.ok(ctx.tools.get(terrain, agent))
        const denied = await first.execute(active, terrain, args)
        assert.equal(denied.isError, true)
        assert.match(denied.content[0].text, unavailable)
        const original = await running
        assert.equal(original.isError, true)
        assert.doesNotMatch(original.content[0].text, unavailable)
      } finally {
        observe.mock.restore()
        await Promise.allSettled([running])
        await cleanup
      }
      assert.equal(ctx.tools.get(terrain, agent), undefined)
      assert.equal(await active.recheck(terrain, AbortSignal.timeout(1_000)), false)
      const fresh = await first.resolve()
      try {
        const denied = await first.execute(fresh, terrain, args)
        assert.equal(denied.isError, true)
        assert.match(denied.content[0].text, unavailable)
      } finally { fresh.dispose() }
      assert.equal(other.exposure(terrain), 'activated')
      assert.deepEqual(await second.select([]), { status: 'STAGED', active: [] })
      assert.equal(ctx.tools.get(terrain, sibling), undefined)
    } finally {
      active.dispose()
      other.dispose()
    }
  })
})

function triangleGlb() {
  const positions = Buffer.from(new Float32Array([0, 0, 0, 2, 0, 0, 0, 0, 3]).buffer)
  const json = JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    buffers: [{ byteLength: positions.length }], bufferViews: [{ buffer: 0, byteLength: positions.length }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [2, 0, 3] }],
  })
  const doc = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4))
  const header = Buffer.alloc(20)
  header.write('glTF')
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(28 + doc.length + positions.length, 8)
  header.writeUInt32LE(doc.length, 12)
  header.write('JSON', 16)
  const binary = Buffer.alloc(8)
  binary.writeUInt32LE(positions.length)
  binary.write('BIN', 4)
  return Buffer.concat([header, doc, binary, positions])
}

test('a prepared 3D preview reaches only the owning Agent until revocation', { timeout: 30_000 }, async () => {
  const model = triangleGlb()
  const sha256 = hash('sha256', model)
  const inputs = JSON.stringify([{
    path: 'assets/site.glb', sha256, objectId: 'site', frameId: 'LOCAL:site',
    originM: [0, 0, 0], allowPreviewCopy: true, attribution: 'Offline fixture', source: 'Fixture',
    sourceVersion: '1', terms: 'Test use',
  }])
  await withProfile('gis-3d-survey', { GIS_3D_WEB_INPUTS: inputs }, async (ctx, addAgent) => {
    const agent = await addAgent()
    const sibling = await addAgent()
    const tools = toolCalls(ctx, agent)
    assert.equal(ctx.tools.get(viewer, agent), undefined)
    const diagnostics = []
    ctx.logger.exporter({
      levels: { default: 2 },
      export: ({ args }) => { diagnostics.push(args.map(String).join(' ')) },
    })
    assert.deepEqual(await tools.select([viewer]), { status: 'STAGED', active: [viewer] }, diagnostics.join('\n'))
    assert.ok(ctx.tools.get(viewer, agent))
    assert.equal(ctx.tools.get(viewer, sibling), undefined)
    assert.equal(ctx.get('gisViewerDelivery'), undefined)
    assert.equal(agent.ctx.get('gisViewerDelivery'), undefined)
    assert.equal(sibling.ctx.get('gisViewerDelivery'), undefined)
    const workspaceRoot = agent.session.header.cwd
    await mkdir(join(workspaceRoot, 'assets'))
    await mkdir(join(workspaceRoot, 'runs'))
    await writeFile(join(workspaceRoot, 'assets/site.glb'), model)
    const step = await tools.resolve()
    try {
      const result = await tools.execute(step, viewer, {
        schema_version: '1', model_ref: 'assets/site.glb', model_sha256: sha256, output_dir: 'runs/site',
      })
      assert.equal(result.isError, false, JSON.stringify(result.content))
      const { viewer_ref, viewer_sha256 } = result.value
      const read = owner => ctx.gisDataPreview.viewer3d({ sessionId: owner.id, workspaceRoot },
        viewer_ref, viewer_sha256, AbortSignal.timeout(5000))
      const preview = await read(agent)
      assert.equal(preview.ok, true, preview.code)
      assert.equal(hash('sha256', preview.html), viewer_sha256)
      const denied = { ok: false, code: 'SESSION_DENIED' }
      assert.deepEqual(await read(sibling), denied)
      assert.deepEqual(await tools.select([]), { status: 'STAGED', active: [] })
      assert.deepEqual(await read(agent), denied)
      assert.equal(ctx.tools.get(viewer, agent), undefined)
    } finally { step.dispose() }
  })
})

test('the developer profile requires its own live GeoAI grant', { timeout: 30_000 }, async () => {
  await withProfile('gis-dev-authoring', {}, async (ctx, addAgent) => {
    const agent = await addAgent()
    assert.equal(ctx.get('gisAgentPluginCreation'), undefined)
    assert.deepEqual(await toolCalls(ctx, agent).select([geoai]), { status: 'UNAVAILABLE' })
    assert.equal(ctx.tools.get(geoai, agent), undefined)
  })
  await withProfile('gis-dev-authoring', { GIS_AUTHORIZE_GEOAI_DEV: '1' }, async (ctx, addAgent) => {
    const agent = await addAgent()
    const sibling = await addAgent()
    const tools = toolCalls(ctx, agent)
    assert.ok(ctx.get('gisAgentPluginCreation'))
    assert.deepEqual(await tools.select([geoai]), { status: 'STAGED', active: [geoai] })
    const active = await tools.resolve()
    try {
      assert.equal(active.exposure(geoai), 'activated')
      assert.equal(ctx.get('gisGeoaiReview'), undefined)
      assert.equal(sibling.ctx.get('gisGeoaiReview'), undefined)
      assert.equal(ctx.tools.get(geoai, sibling), undefined)
      delete process.env.GIS_AUTHORIZE_GEOAI_DEV
      const denied = await tools.execute(active, geoai, {})
      assert.equal(denied.isError, true)
      assert.match(denied.content[0].text, unavailable)
      assert.deepEqual(await tools.select([]), { status: 'STAGED', active: [] })
      assert.equal(ctx.tools.get(geoai, agent), undefined)
    } finally { active.dispose() }
  })
})
