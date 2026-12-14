import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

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
await test('real DSH GIS profiles', async t => {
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
        assert.ok(a.candidateCapabilities.length)
        assert.ok(a.admittedTools.every(name => !a.candidateCapabilities.flatMap(card => card.tools).includes(name)))
        assert.doesNotMatch(JSON.stringify(a), /"parameters":/u)
        const view = await ctx.gisPluginCatalog.runtimeAggregate({ scope: agent, presetId: profile }, {})
        assert.equal(view.sources.catalog.value.length, 108)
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
