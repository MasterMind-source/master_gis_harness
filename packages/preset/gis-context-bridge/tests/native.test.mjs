import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import '../../../gis/sandbox-runner/tests/isolated-broker.mjs'
import inputs from '../../../../scripts/gis-e2e/g4-inputs.json' with { type: 'json' }

const root = new URL('../../../../', import.meta.url)
const load = path => import(new URL(path, root))
const { runProfile } = await load('apps/cli/lib/profile-boot.js')
const { loadLayeredEnv } = await load('packages/boot/app-boot/lib/index.js')
const { SessionId } = await load('packages/core/session/lib/index.js')
const { LlmAdapter, createUserMessage } = await load('packages/llm/llm/lib/index.js')
const { CompactionId, compactCheckpointSource } = await load('packages/compaction/compaction/lib/index.js')
const { setSandboxMode } = await load('packages/sandbox/sandbox-policy/lib/index.js')
const { discoveryToolId, discoveryToolName } = await load('packages/gis/agent-tool-discovery/lib/index.js')
const source = 'gis-agent-context'
const profiles = ['gis-core', 'gis-terrain-hydro']
const uid = () => crypto.randomUUID()
const bridges = request => request.messages.filter(message => message.source?.kind === source && !message.source.superseded)
const output = request => request.messages.filter(message => message.role === 'tool').map(message => {
  assert.equal(Boolean(message.isError), false, message.content[0].text)
  return JSON.parse(message.content[0].text)
})
const newUser = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

class Replay extends LlmAdapter {
  requests = []
  callsLeft = 0
  async resolveModel(provider, model) {
    return { provider, id: model, name: model, context: { contextWindow: 1000000 } }
  }
  async *stream(options) {
    if (options.purpose === undefined) this.requests.push(options)
    if (options.purpose === undefined && this.callsLeft > 0) {
      this.callsLeft--
      const version = output(options).at(-1)?.catalogVersion
      const args = version ? { expectedCatalogVersion: version, limit: 20 } : { limit: 20 }
      const block = { type: 'tool-call', id: uid(), name: discoveryToolName, arguments: JSON.stringify(args) }
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'block-end', index: 0, block }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Done.' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function observeSkills(ctx, agent) {
  const { skills } = await ctx.skills.snapshot({ cwd: agent.session.header.cwd, scope: agent })
  return skills.map(({ name, description }) => [name, description])
}

function compactContext(session, id) {
  const node = session.snapshotEvents().find(event => event.type === 'user/message' && event.data.id === id)
  assert.ok(node)
  const compactionId = CompactionId(uid())
  const start = session.append('compaction/start', { compactionId, turn: 0 })
  const summary = [{ type: 'text', text: 'Earlier workspace context was compacted.' }]
  const range = { start: node.seq, end: node.seq }
  const folded = session.append('compaction/summary', { compactionId, summary, shadowedRange: range,
    shadowedSeqs: [node.seq], shadowedTokenCount: 0, provider: 'gis-fixture', model: 'gis-fixture' })
  session.append('user/message', createUserMessage({ content: summary, source: compactCheckpointSource(compactionId) }),
    { surfaceOp: { op: 'replace', startSeq: node.seq, endSeq: node.seq }, sourceEventSeqs: [start.seq, folded.seq, node.seq] })
  session.append('compaction/end', { compactionId, turn: 0 })
}

test('M2.1 public tool name is compatible across four provider declaration formats', () => {
  assert.equal(discoveryToolId, 'gis.discover_capabilities')
  assert.match(discoveryToolName, /^[a-zA-Z0-9_-]{1,64}$/u, 'Anthropic')
  assert.match(discoveryToolName, /^[a-zA-Z0-9_-]{1,64}$/u, 'OpenAI')
  assert.match(discoveryToolName, /^[a-zA-Z_][a-zA-Z0-9_.:-]{0,63}$/u, 'Gemini')
  assert.match(discoveryToolName, /^[a-zA-Z0-9_-]{1,64}$/u, 'DeepSeek')
})

const evidence = {}
test('real DSH GIS profiles', async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'm2gis-'))
  t.after(() => rm(fixture, { recursive: true, force: true }))
  const seen = new Map()
  for (const profile of profiles) {
    const deployment = join(fixture, profile)
    const cwd = join(deployment, 'primary')
    const other = join(deployment, 'other')
    const skillName = 'skill-geodata-intake'
    await mkdir(join(cwd, 'skills', skillName), { recursive: true })
    await mkdir(other)
    await writeFile(join(cwd, 'skills', skillName, 'SKILL.md'),
      '---\nname: skill-geodata-intake\ndescription: Stable fixture description\n---\nFixture.\n')
    const path = profile + '.geojson'
    const foreignPath = 'second-session.geojson'
    await writeFile(join(cwd, path), '{}')
    await writeFile(join(other, foreignPath), '{}')
    const doctor = join(deployment, 'doctor.json')
    const report = ready => writeFile(doctor, JSON.stringify({ schemaVersion: 1, profiles: [{ name: profile, ready }] }))
    await report(true)
    const patch = join(deployment, 'fixture.yml')
    await writeFile(patch, `- id: gis-context-bridge
  config:
    profile: ${profile}
    workspaceRoot: ${JSON.stringify(deployment)}
    modelSkillAllowlist: [skill-geodata-intake]
    doctorSnapshot: ${JSON.stringify(doctor)}
    candidates: !!js globalThis.gisFixture.candidates
    authorize: !!js globalThis.gisFixture.authorize
`)
    const prevRoot = process.env.GIS_WORKSPACE_ROOT
    const prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = join(deployment, 'dsh')
    process.env.GIS_WORKSPACE_ROOT = deployment
    let ctx
    let revoked = false
    let conflict = false
    let sourceReads = 0
    globalThis.gisFixture = {
      authorize: session => !revoked || session.header.cwd !== cwd,
      async candidates(session, signal) {
        sourceReads++
        const primary = session.header.cwd === cwd
        const relativePath = primary ? path : foreignPath
        const target = await ctx.fs.resolve(relativePath, { cwd: session.header.cwd, signal })
        const { version } = await ctx.fs.stat(target, signal)
        const values = primary && conflict ? ['EPSG:4326', 'EPSG:3857'] : ['EPSG:4326']
        const observations = values.map((value, index) => ({
          field: 'crs', value, source: { kind: 'inspection', ref: 'fixture-' + index, observedAt: 1 },
        }))
        observations.push({ field: 'extent', value: '[0,0,1,1]', source: { kind: 'inspection', ref: 'extent', observedAt: 1 } })
        return [{ id: 'fixture', relativePath, kind: 'vector', selection: 'selected', expectedVersion: version, observations }]
      },
    }
    const adapter = new Replay()
    const handles = []
    try {
      ;({ ctx } = await runProfile({ environment: loadLayeredEnv('dsh'), profile, patchFiles: [patch], args: ['--port', '0', '--no-open'] }))
      ctx.llm.registerAdapter(['gis-fixture'], adapter)
      const create = async (directory, suffix) => {
        const handle = await ctx.agents.create({
          sessionId: SessionId('gis-step6-' + suffix),
          meta: { cwd: directory },
          agentOptions: { provider: 'gis-fixture', model: 'gis-fixture' },
          setup: agentCtx => ctx.agentPresets.mount(agentCtx).then(() => undefined),
        })
        handles.push(handle)
        return handle.agent
      }
      const agent = await create(cwd, 'shared-across-profiles')
      const schema = ctx.tools.schemas(agent)
      const schemas = ctx.tools.schemas()
      evidence[profile] = {
        agent: { tools: schema.length, bytes: Buffer.byteLength(JSON.stringify(schema), 'utf8') },
        global: { tools: schemas.length, bytes: Buffer.byteLength(JSON.stringify(schemas), 'utf8') },
      }
      const run = async (caller = agent) => {
        const before = adapter.requests.length
        caller.followup(newUser('Continue GIS work.'))
        await caller.whenIdle()
        assert.ok(adapter.requests.length > before)
        return adapter.requests.at(-1)
      }
      let first
      await t.test(`M2.1 ${profile}: native multi-step revalidation and attributed source cards`, async () => {
        setSandboxMode(agent.session, 'read-only')
        adapter.callsLeft = 2
        first = await run()
        const [a, b] = output(first)
        assert.equal(a.status, 'OK')
        assert.equal(b.status, 'OK')
        assert.equal(b.catalogVersion, a.catalogVersion)
        assert.notEqual(b.snapshotRef, a.snapshotRef)
        assert.equal(a.sources.length, 6)
        assert.equal(a.sources.find(item => item.source === 'policy-validated MCP registry').freshness, 'fresh')
        assert.equal(a.backendReady, true)
        assert.ok(first.tools.some(tool => tool.name === discoveryToolName))
        assert.ok(a.admittedTools.length)
        assert.ok(a.candidateSkills.includes(skillName))
        const initial = JSON.parse(bridges(adapter.requests[0])[0].content[0].text.split('\n')[1])
        assert.deepEqual(initial.skills, [skillName])
        assert.ok(initial.tools.includes(discoveryToolName))
        assert.match(initial.revision, /^[0-9a-f]{64}$/u)
        assert.ok(a.candidateCapabilities.length)
        assert.ok(a.admittedTools.every(name => !a.candidateCapabilities.flatMap(card => card.tools).includes(name)))
        assert.doesNotMatch(JSON.stringify(a), /"parameters":/u)
        const view = await ctx.gisPluginCatalog.runtimeAggregate({ scope: agent, presetId: profile }, {})
        assert.equal(view.sources.catalog.value.length, 120)
        assert.equal(view.sources.installation.value.find(row => row.id === 'gis-coordinate').loader, 'active')
      })
      await t.test(`M2.2 ${profile}: unchanged steps preserve offline prefix and append zero context bytes`, async () => {
        assert.ok(first)
        const second = await run()
        assert.equal(bridges(first).length, 1)
        assert.deepEqual(bridges(second), bridges(first))
        assert.match(JSON.stringify(bridges(second)), /EPSG:4326/u)
        assert.deepEqual(second.messages[0], first.messages[0])
        assert.match(JSON.stringify(second.messages[0]), /vertical datum/u)
        assert.deepEqual(second.tools, first.tools)
        evidence[profile].offlineUnchangedContextBytes = 0
      })
      let revised
      await t.test(`M2.2 ${profile}: revision and CRS conflict refresh a bounded summary`, async () => {
        await writeFile(join(cwd, path), '{"updated":true}')
        const changed = await run()
        assert.notEqual(bridges(changed).at(-1).id, bridges(first).at(-1).id)
        conflict = true
        revised = await run()
        assert.match(JSON.stringify(bridges(revised).at(-1)), /CONFLICT/u)
        assert.notEqual(bridges(revised).at(-1).id, bridges(changed).at(-1).id)
        assert.ok(Buffer.byteLength(JSON.stringify(bridges(revised).at(-1).content), 'utf8') <= 4096)
      })
      await t.test(`M2.2 ${profile}: surface replacement during compaction triggers recovery`, async () => {
        const id = bridges(revised).at(-1).id
        compactContext(agent.session, id)
        assert.ok(!agent.session.deriveMessages().some(message => message.id === id))
        const recovered = bridges(await run()).at(-1)
        assert.notEqual(recovered.id, id)
        assert.deepEqual(recovered.content, bridges(revised).at(-1).content)
      })
      await t.test(`M2.2 ${profile}: revocation refuses reads and removes paths from fresh requests`, async () => {
        const before = sourceReads
        revoked = true
        const denied = await run()
        assert.equal(sourceReads, before)
        assert.equal(bridges(denied).at(-1).content[0].text, 'GIS workspace context\n{"refused":1}')
        assert.doesNotMatch(JSON.stringify(denied.messages), new RegExp(path, 'u'))
        assert.match(JSON.stringify(agent.session.snapshotEvents()), new RegExp(path, 'u'))
        assert.deepEqual(bridges(await run()), bridges(denied))
      })
      await t.test(`M2.2 ${profile}: independent Sessions and Profiles`, async () => {
        const second = await create(other, 'second-session')
        const request = await run(second)
        assert.match(JSON.stringify(bridges(request)), new RegExp(foreignPath, 'u'))
        assert.doesNotMatch(JSON.stringify(bridges(request)), new RegExp(path, 'u'))
        assert.ok(!JSON.stringify(bridges(first)).includes(foreignPath))
        for (const [previous, oldRequest] of seen) {
          assert.ok(!JSON.stringify(bridges(first)).includes(previous))
          assert.ok(!JSON.stringify(bridges(oldRequest)).includes(path))
        }
        seen.set(path, first)
      })
      await t.test(`M2.1 ${profile}: freshness expires and doctor does not change Skill descriptions`, async () => {
        const skills = await observeSkills(ctx, agent)
        assert.ok(skills.some(([name, description]) => name === skillName && description === 'Stable fixture description'))
        await report(false)
        await utimes(doctor, 1, 1)
        // Execute the tool on a real new step, without needing a live LLM.
        adapter.callsLeft = 1
        const read = output(await run()).at(-1)
        assert.equal(read.backendReady, null)
        assert.equal(read.sources.find(item => item.source === 'gis-doctor').freshness, 'expired')
        assert.deepEqual(await observeSkills(ctx, agent), skills)
        assert.equal(JSON.parse(await readFile(doctor, 'utf8')).profiles[0].ready, false)
      })
    } finally {
      for (const handle of handles.reverse()) await handle.dispose()
      await ctx?.fiber.dispose()
      if (prevRoot === undefined) delete process.env.GIS_WORKSPACE_ROOT
      else process.env.GIS_WORKSPACE_ROOT = prevRoot
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
      delete globalThis.gisFixture
    }
  }
  if (process.env.GIS_M2_EVIDENCE) await writeFile(process.env.GIS_M2_EVIDENCE, JSON.stringify(evidence, null, 2) + '\n')
})

test('launcher injects authorized metadata and stages thematic tools across real native requests', async t => {
  const { execFileSync } = await import('node:child_process')
  const { symlink } = await import('node:fs/promises')
  const { fileURLToPath } = await import('node:url')
  const { defineTool } = await load('packages/core/tools/lib/index.js')
  const deployment = await mkdtemp(join(tmpdir(), 'gis-packs-'))
  const cwd = join(deployment, 'session')
  const previous = { ...process.env }
  let ctx, handle
  t.after(async () => {
    await handle?.dispose()
    await ctx?.fiber.dispose()
    for (const key of ['GIS_WORKSPACE_ROOT', 'DSH_HOME']) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
    await rm(deployment, { recursive: true, force: true })
  })
  await mkdir(cwd)
  process.env.GIS_WORKSPACE_ROOT = deployment
  process.env.DSH_HOME = join(deployment, 'home')
  await mkdir(join(cwd, 'assets'))
  await writeFile(join(cwd, 'assets', 'survey.csv'), 'x,y\n1,2\n')
  const file = join(cwd, 'point.geojson')
  await writeFile(file, JSON.stringify({ type: 'FeatureCollection', features: [{
    type: 'Feature', properties: { hidden: '/private/not-a-resource' }, geometry: { type: 'Point', coordinates: [7, 9] },
  }] }))
  await writeFile(join(deployment, 'outside.geojson'), '{}')
  await symlink(join(deployment, 'outside.geojson'), join(cwd, 'untrusted.geojson'))
  execFileSync('/usr/bin/python3', ['-I', '-c', `
from osgeo import gdal,osr
gdal.UseExceptions()
import sys
ds=gdal.GetDriverByName('GTiff').Create(sys.argv[1],3,2,2,gdal.GDT_Byte)
ds.SetGeoTransform([0,1,0,5,0,-1])
crs=osr.SpatialReference()
crs.ImportFromEPSG(4326)
ds.SetSpatialRef(crs)
ds=None`, join(cwd, 'scene.tif')])
  const compiler = fileURLToPath(new URL('packages/gis/bundle-manifest/compile.mjs', root))
  const patch = join(deployment, 'selection.yml')
  const choices = ['gis-pack-remote-sensing', 'gis-pack-vector-data']
  const { deferredTools } = JSON.parse(execFileSync(process.execPath, [compiler, '--compose', ...choices]))
  const grants = join(deployment, 'grants.json')
  await writeFile(grants, JSON.stringify(Object.fromEntries(['agriculture', 'flood'].map(id => [
    'gis-rs-app-' + id, { workspaceRoot: cwd, ...inputs[id].config },
  ]))))
  await writeFile(patch, execFileSync(process.execPath, [compiler, '--patch', ...choices], {
    env: { ...process.env, GIS_PACK_CONFIG: grants },
  }))
  ;({ ctx } = await runProfile({ environment: loadLayeredEnv('dsh'), profile: 'gis-core', patchFiles: [patch], args: ['--port', '0', '--no-open'] }))
  class StagedReplay extends Replay {
    async resolveModel(provider, model) { return { ...await super.resolveModel(provider, model), toolUpdate: 'addition-only' } }
    async *stream(options) {
      if (options.purpose === undefined && this.call) {
        this.requests.push(options)
        const block = { type: 'tool-call', id: uid(), ...this.call }
        this.call = undefined
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'block-end', index: 0, block }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      } else yield * super.stream(options)
    }
  }
  const adapter = new StagedReplay()
  ctx.llm.registerAdapter(['gis-fixture'], adapter)
  const register = name => ctx.tools.register(defineTool({
    name, description: 'Fixture', parameters: {},
    output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'ok' }] },
    async execute() { return 'ok' },
  }))
  const flood = 'flood.cems.delineation_area'
  const thematic = 'agriculture.nass.corn_calendar'
  assert.ok(deferredTools.includes(thematic) && deferredTools.includes(flood))
  handle = await ctx.agents.create({
    sessionId: SessionId('gis-packs'), meta: { cwd },
    agentOptions: { provider: 'gis-fixture', model: 'gis-fixture' },
    setup: agentCtx => ctx.agentPresets.mount(agentCtx).then(() => undefined),
  })
  const { agent } = handle
  const run = async (name, args = {}) => {
    const start = adapter.requests.length
    if (name) adapter.call = { name, arguments: JSON.stringify(args) }
    agent.followup(newUser('Continue.'))
    await agent.whenIdle()
    assert.ok(adapter.requests.length > start)
    return adapter.requests.at(-1)
  }
  const manifest = request => JSON.parse(bridges(request).at(-1).content[0].text.split('\n')[1])
  const first = await run()
  const initial = manifest(first)
  assert.equal(initial.files.find(row => row.path === 'point.geojson').geometry, 'Point')
  assert.deepEqual(initial.files.find(row => row.path === 'scene.tif'), {
    path: 'scene.tif', kind: 'raster', crs: 'EPSG:4326', extent: [0, 3, 3, 5], bands: 2,
  })
  assert.doesNotMatch(JSON.stringify(initial), /outside|untrusted|private/u)
  assert.ok(initial.files.some(row => row.path === 'assets/survey.csv'))
  assert.ok(initial.tools.includes('vector.buffer'))
  assert.deepEqual(initial.deferred, [])
  assert.deepEqual(first.tools.filter(row => row.deferLoading), [])
  for (const name of deferredTools) assert.equal(ctx.tools.get(name, agent), undefined)
  assert.deepEqual(bridges(await run()), bridges(first))
  const unregister = register('new_pack_tool')
  const changed = manifest(await run())
  assert.notEqual(changed.revision, initial.revision)
  assert.ok(changed.tools.includes('new_pack_tool'))
  unregister()
  await rm(file)
  const removed = await run()
  assert.equal(bridges(removed).length, 1)
  assert.doesNotMatch(JSON.stringify(removed.messages), /point\.geojson/u)
  const control = 'gis_set_active_tools'
  const activated = await run(control, { names: [flood, thematic] })
  assert.deepEqual(activated.tools.filter(row => !row.deferLoading), first.tools)
  assert.deepEqual(activated.tools.filter(row => row.deferLoading).map(row => row.name), [thematic, flood])
  assert.deepEqual(manifest(activated).deferred, [thematic, flood])
  for (const name of [thematic, flood]) {
    assert.ok(ctx.tools.get(name, agent))
    assert.equal(ctx.tools.get(name), undefined)
  }
  const additions = request => request.messages.filter(message => message.role === 'developer')
    .flatMap(message => message.content.filter(block => block.type === 'tool-addition').map(block => block.toolName))
  assert.deepEqual(additions(activated), [thematic, flood].sort())
  const attempted = await run(thematic, { input: 'assets/other.json', state: 'IA', thresholdPercent: 50, output: 'runs/test' })
  const refusal = attempted.messages.filter(message => message.role === 'tool').at(-1)
  assert.equal(refusal.isError, true)
  assert.match(refusal.content[0].text, /PATH_DENIED/u)
  const revoked = await run(control, { names: [] })
  assert.deepEqual(revoked.tools, first.tools)
  assert.deepEqual(additions(revoked), [])
  const denied = await run(thematic)
  assert.equal(denied.messages.filter(message => message.role === 'tool').at(-1).isError, true)
  for (const name of [thematic, flood]) assert.equal(ctx.tools.get(name, agent), undefined)
  assert.match(denied.messages.filter(message => message.role === 'tool').at(-1).content[0].text, /GIS thematic tool unavailable/u)
  for (let i = 0; i < 28; i++) await writeFile(join(cwd, '点'.repeat(75) + i + '.csv'), 'x,y')
  const bounded = await run()
  assert.ok(Buffer.byteLength(JSON.stringify(bridges(bounded).at(-1).content)) <= 4096)
  assert.ok(manifest(bounded).omitted > 0)
  assert.ok(manifest(bounded).tools.includes('vector.buffer'))
  assert.ok(manifest(bounded).files.length > 0)
})

test('flagship mounts the workbench without granting code execution or developer tools', async t => {
  const { execFileSync } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const directory = await mkdtemp(join(tmpdir(), 'gis-flagship-'))
  const previous = { ...process.env }
  let ctx, handle
  t.after(async () => {
    await handle?.dispose()
    await ctx?.fiber.dispose()
    for (const key of ['GIS_WORKSPACE_ROOT', 'DSH_HOME']) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
    await rm(directory, { recursive: true, force: true })
  })
  process.env.GIS_WORKSPACE_ROOT = directory
  process.env.DSH_HOME = join(directory, 'home')
  const compiler = fileURLToPath(new URL('packages/gis/bundle-manifest/compile.mjs', root))
  const patch = join(directory, 'flagship.yml')
  await writeFile(patch, execFileSync(process.execPath, [compiler, '--patch', 'gis-pack-workbench-all'], {
    env: { ...process.env, GIS_PACK_CONFIG: '' },
  }))
  ;({ ctx } = await runProfile({ environment: loadLayeredEnv('dsh'), profile: 'gis-core', patchFiles: [patch],
    args: ['--port', '0', '--host', '127.0.0.1', '--no-open'] }))
  const adapter = new Replay()
  ctx.llm.registerAdapter(['gis-fixture'], adapter)
  handle = await ctx.agents.create({
    sessionId: SessionId('flagship'), meta: { cwd: directory },
    agentOptions: { provider: 'gis-fixture', model: 'gis-fixture' },
    setup: agentCtx => ctx.agentPresets.mount(agentCtx).then(() => undefined),
  })
  const { agent } = handle
  agent.followup(newUser('Inspect this instance.'))
  await agent.whenIdle()
  const request = adapter.requests[0]
  const names = request.tools.map(tool => tool.name)
  assert.ok(names.includes('vector.buffer') && names.includes('gis_set_active_tools') && names.includes('raster.inspect'))
  assert.ok(!names.includes('map.produce'))
  assert.equal(ctx.tools.get('map.produce', agent), undefined)
  assert.deepEqual(names, [...names].sort())
  for (const name of ['gis_author_trial', 'run_code', 'bash', 'pwsh', 'shell', 'gis_geoai_lab']) {
    assert.ok(!names.includes(name))
    assert.equal(ctx.tools.executable(name, agent), undefined)
  }
  assert.equal(ctx.get('gisAgentPluginCreation'), undefined)
  assert.doesNotMatch(JSON.stringify(bridges(request)), /geoai-dev|geoai-lab|agent-plugin-creation/u)
})

test('live request projection refreshes owner state on retry and clears when access is withdrawn', async t => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { default: Sessions } = await load('packages/core/session/src/index.ts')
  const { default: SessionProjections } = await load('packages/session/session-projection/src/index.ts')
  const { commitRequestState } = await load('packages/core/agent-loop/src/runtime-context.ts')
  const { installContext } = await import('../src/context.ts')
  const { gisContextBudgetSchema } = await import('../src/index.ts')
  const workspace = await mkdtemp(join(tmpdir(), 'gis-request-state-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(workspace, { recursive: true, force: true })
  })
  await ctx.plugin(SessionProjections)
  await ctx.plugin(Sessions)
  const session = ctx.sessions.create('request-state', { meta: { cwd: workspace } })
  const agent = { id: session.id, session }
  const signal = new AbortController().signal
  let allowed = true
  let fileAllowed = true
  let selectionVersion = 'a'.repeat(64)
  let tool = 'vector.buffer'
  const digests = {
    graphDigest: 'b'.repeat(64), paramsDigest: 'c'.repeat(64), assetSnapshotDigest: 'd'.repeat(64), budgetDigest: 'e'.repeat(64),
  }
  let runId = 'workflow-1'
  const assembly = {}
  const toolSet = {}
  ctx.provide('agents', { list: () => [agent], get: id => id === agent.id ? agent : undefined })
  ctx.provide('systemPrompt', { section: () => () => {} })
  ctx.provide('sandboxPolicy', { resolve: () => ({ workspaceRoot: workspace }) })
  ctx.provide('tools', { schemas: () => [] })
  ctx.provide('gisAgentContext', {
    limits: { maxReferences: 1, snapshotBytes: 800 },
    async select(_owner, request) {
      assert.equal(request.maxItems, 1)
      assert.equal(request.maxBytes, 800)
      assert.equal(request.candidates.length, 1)
      return { items: [{ ...request.candidates[0], file: { version: '1' }, fields: [] }],
        omitted: { byteBudget: 0, unauthorized: 0 } }
    },
  })
  const mounted = ctx.plugin({
    inject: ['agents', 'sessions', 'tools', 'systemPrompt', 'sessionProjections', 'sandboxPolicy', 'gisAgentContext'],
    async apply(child) {
      await installContext(child, {
        profile: 'gis-core', workspaceRoot: workspace, bundleVersion: '1.0.0', packRevision: 'v1',
        maxReferences: 2, snapshotBytes: 900, maxBytes: 1000, selectionTurnBytes: 512,
        historicalCodePolicy: { toolOutputBytes: 640, sourceBytes: false },
        enabledPacks: ['gis-pack-foundation'], authorizeRequestState: () => allowed,
        authorize: (_session, candidate) => allowed && (!candidate || fileAllowed),
        candidates: async () => [{ id: 'first', relativePath: 'private-survey.csv', kind: 'metadata' }, { id: 'second' }],
        readSelectionState: () => selectionVersion ? { version: selectionVersion } : undefined,
        readWorkflowState: () => runId ? {
          runId, state: 'running', ...digests, receiptIds: ['f'.repeat(64), '/private/receipt'],
          artifactIds: ['artifact-1', '/private/file'],
          privatePayload: 'secret',
        } : undefined,
      }, async () => [], () => () => tool ? [tool] : [])
    },
  })
  await mounted
  const history = owner => ctx.waterfall('session/model-message-options', owner, () => ({ protectedTurns: new Set([2]) }))
  assert.deepEqual(history(session), {
    protectedTurns: new Set([2]),
    historicalCodePolicy: { enabled: true, assistantCodeBytes: 2048, sourceBytes: false, workflowBytes: 4096, toolOutputBytes: 640 },
  })
  assert.equal(history({ id: session.id }).historicalCodePolicy, undefined)
  let preset = 'other'
  ctx.provide('agentPresets', { presetForSession: () => preset })
  assert.equal(history(session).historicalCodePolicy, undefined)
  preset = 'gis-core'
  assert.equal(history(session).historicalCodePolicy.toolOutputBytes, 640)
  for (const options of [
    { maxBytes: 4097 }, { maxItems: 0 }, { maxReferences: 129 }, { snapshotBytes: 1048577 },
    { selectionTurnBytes: 32769 }, { historicalCodePolicy: { sourceBytes: 0 } },
  ]) assert.throws(() => gisContextBudgetSchema.parse(options))
  assert.equal(gisContextBudgetSchema.parse({ historicalCodePolicy: { sourceBytes: false } }).historicalCodePolicy.sourceBytes, false)
  ctx.waterfall('system-prompt/assemble', assembly, { agent, toolSet }, () => assembly)
  let step = 1
  const prepare = async (verifiedSelections = ['x'.repeat(512)]) => {
    const messages = [createUserMessage({ content: [{ type: 'text', text: 'Proceed' }],
      source: { kind: 'user', rpcId: uid(), verifiedSelections } })]
    const decision = await ctx.waterfall('agent/pre-step', { agent, messages, turn: 1, step, signal },
      async () => ({ kind: 'enter', messages }))
    for (const message of decision.messages) session.append('user/message', message, { surfaceOp: 'append' })
    return decision
  }
  const decision = await prepare()
  assert.ok(decision.messages.some(message => message.content[0].text.startsWith('GIS workspace context')))
  assert.ok(decision.messages.every(message => !message.content[0].text.startsWith('GIS preview selections')))
  const project = (model = 'initial') => {
    const sections = ctx.waterfall('agent/request-projection',
      { agent, turn: 1, step, signal, config: { provider: 'fixture', model } },
      () => [{ name: 'other', text: 'Other current state.' }])
    commitRequestState(session, sections)
    return sections.find(section => section.name === 'gis-state')
  }
  const initial = project()
  assert.ok(initial)
  assert.doesNotMatch(initial.text, /private|secret/u)
  assert.ok(!initial.text.includes(workspace))
  const first = JSON.parse(initial.text.split('\n')[1])
  assert.deepEqual(first.workflow, { runId, state: 'running', ...digests, receiptIds: ['f'.repeat(64)], artifactIds: ['artifact-1'] })
  assert.equal(first.selectionVersion, selectionVersion)
  assert.equal(first.truncated, 2)
  assert.equal(first.toolGroup, 'changed')
  assert.equal(first.bundleVersion, '1.0.0')
  selectionVersion = '0'.repeat(64)
  runId = 'workflow-2'
  tool = ''
  const retry = JSON.parse(project('switched').text.split('\n')[1])
  assert.equal(retry.workflow.runId, runId)
  assert.equal(retry.selectionVersion, selectionVersion)
  assert.deepEqual(retry.activatedTools, [])
  assert.equal(retry.toolGroup, 'changed')
  const previousRun = runId
  runId = ''
  selectionVersion = ''
  const withdrawn = JSON.parse(project().text.split('\n')[1])
  assert.equal(withdrawn.workflow, undefined)
  assert.equal(withdrawn.selectionVersion, undefined)
  assert.doesNotMatch(JSON.stringify(session.deriveMessages()), new RegExp(previousRun, 'u'))
  allowed = false
  assert.equal(project(), undefined)
  assert.doesNotMatch(JSON.stringify(session.deriveMessages()), /workflow-1|workflow-2/u)
  allowed = true
  const visible = () => JSON.stringify(session.projectModelMessages().messages)
  const selection = ['{"feature":"private-selection"}']
  await t.test('the next prepared step drops withdrawn selections even with identical workspace metadata', async () => {
    selectionVersion = 'a'.repeat(64)
    await prepare(selection)
    assert.ok(project())
    assert.match(visible(), /private-selection/u)
    step++
    await prepare([])
    project()
    assert.match(visible(), /private-selection/u)
    step++
    selectionVersion = ''
    await prepare([])
    assert.ok(project())
    assert.doesNotMatch(visible(), /private-selection|verifiedSelections/u)
    assert.match(JSON.stringify(session.snapshotEvents()), /private-selection/u)
  })
  await t.test('a version change between preparation and dispatch clears details before the request', async () => {
    selectionVersion = 'a'.repeat(64)
    await prepare(selection)
    selectionVersion = 'b'.repeat(64)
    assert.ok(project())
    assert.doesNotMatch(visible(), /private-selection/u)
  })
  await t.test('a retry immediately drops the visible selection when its owner withdraws the version', async () => {
    await prepare(selection)
    assert.ok(project())
    assert.match(visible(), /private-selection/u)
    selectionVersion = ''
    assert.ok(project('retry'))
    assert.doesNotMatch(visible(), /private-selection|verifiedSelections/u)
    selectionVersion = 'c'.repeat(64)
  })
  await t.test('a file-only denial removes the workspace and selection on the very first retry', async () => {
    await prepare(selection)
    assert.ok(project())
    assert.match(visible(), /private-selection/u)
    assert.match(visible(), /private-survey/u)
    fileAllowed = false
    assert.equal(project('retry'), undefined)
    assert.doesNotMatch(visible(), /private-selection|private-survey/u)
    fileAllowed = true
    assert.equal(project('retry'), undefined)
    assert.doesNotMatch(visible(), /private-selection|private-survey/u)
  })
  await prepare([])
  assert.ok(project())
  await mounted.dispose()
  assert.equal(history(session).historicalCodePolicy, undefined)
  assert.equal(project(), undefined)
  assert.ok(!session.deriveMessages().some(message => message.source?.kind === source && !message.source.superseded))
})
