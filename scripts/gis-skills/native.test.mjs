import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { profileSkills } from './profiles.mjs'
import { test } from 'node:test'
import { runProfile } from '../../apps/cli/lib/profile-boot.js'
import { loadLayeredEnv } from '../../packages/boot/app-boot/lib/index.js'
import { CompactionId, compactCheckpointSource } from '../../packages/compaction/compaction/lib/index.js'
import { SessionId } from '../../packages/core/session/lib/index.js'
import { LlmAdapter, createUserMessage } from '../../packages/llm/llm/lib/index.js'

const intake = 'skill-geodata-intake'
const privateSkill = 'skill-gis-environment-diagnosis'
const coreSkill = 'skill-vector-overlay-topology'
const terrainSkill = 'skill-watershed-exploration'
const excluded = 'skill-not-allowlisted'
const selection = { provider: 'gis-skill-fixture', model: 'gis-skill-fixture' }
const user = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

class RecordingAdapter extends LlmAdapter {
  requests = []

  async resolveModel(provider, id) {
    return { provider, id, name: id, context: { contextWindow: 1000000 } }
  }

  async *stream(options) {
    // Background Session titles use the same adapter, outside the agent turn.
    if (options.purpose !== 'session-title') this.requests.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Done.' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function addSkill(root, name, description, userOnly = false) {
  const folder = join(root, name)
  await mkdir(folder, { recursive: true })
  const extra = userOnly ? 'disable-model-invocation: true\nuser-invocable: true\n' : ''
  await writeFile(join(folder, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n${extra}---\nFixture instructions.\n`)
}

function compact(session, entry) {
  const old = session.snapshotEvents().find(event => event.type === 'user/message' && event.data.id === entry.id)
  assert.ok(old)
  const compactionId = CompactionId(crypto.randomUUID())
  const start = session.append('compaction/start', { compactionId, turn: 1 })
  const summary = [{ type: 'text', text: 'Prior context compacted.' }]
  const folded = session.append('compaction/summary', { compactionId, summary,
    shadowedRange: { start: old.seq, end: old.seq }, shadowedSeqs: [old.seq], shadowedTokenCount: 0, ...selection })
  session.append('user/message', createUserMessage({ content: summary, source: compactCheckpointSource(compactionId) }),
    { surfaceOp: { op: 'replace', startSeq: old.seq, endSeq: old.seq }, sourceEventSeqs: [start.seq, folded.seq, old.seq] })
  session.append('compaction/end', { compactionId, turn: 1 })
}

test('real DSH scoped Skill catalog, invocation, shadowing and compaction recovery', async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'gis-bundled-'))
  t.after(() => rm(fixture, { recursive: true, force: true }))
  const skillsRoot = join(fixture, 'independent-skills')
  await cp(new URL('../../skills/', import.meta.url), skillsRoot, { recursive: true })
  await addSkill(skillsRoot, coreSkill, 'Core overlay fixture')
  await addSkill(skillsRoot, terrainSkill, 'Terrain exploration fixture')
  await addSkill(skillsRoot, excluded, 'Excluded fixture')

  const keys = ['GIS_WORKSPACE_ROOT', 'GIS_SKILLS_ROOT', 'DSH_HOME']
  const saved = keys.map(key => process.env[key])
  const held = []
  try {
    for (const [profile, own, other, count] of [
      ['gis-core', coreSkill, terrainSkill, 25],
      ['gis-terrain-hydro', terrainSkill, coreSkill, 22],
      ['gis-remote-sensing', 'skill-forest-canopy-monitoring', coreSkill],
      ['gis-3d-survey', 'skill-3d-glb-delivery', terrainSkill],
      ['gis-dev-authoring', 'skill-dsh-native-gis-tool', coreSkill],
    ]) {
      const deployment = join(fixture, profile)
      const primary = join(deployment, 'primary')
      const secondary = join(deployment, 'secondary')
      await addSkill(join(primary, 'skills'), intake, `Project override for ${profile}`)
      await mkdir(secondary)
      process.env.GIS_WORKSPACE_ROOT = deployment
      process.env.GIS_SKILLS_ROOT = skillsRoot
      process.env.DSH_HOME = join(deployment, 'dsh')

      const { ctx } = await runProfile({ environment: loadLayeredEnv('dsh'), profile, patchFiles: [], args: ['--port', '0', '--no-open'] })
      const handles = []
      held.push({ ctx, handles })
      const adapter = new RecordingAdapter()
      ctx.llm.registerAdapter([selection.provider], adapter)
      async function create(cwd, id) {
        const handle = await ctx.agents.create({ sessionId: SessionId(id), meta: { cwd }, agentOptions: selection,
          setup: agentCtx => ctx.agentPresets.mount(agentCtx).then(() => undefined) })
        handles.push(handle)
        return handle.agent
      }
      const agent = await create(primary, 'shared-primary')
      const separate = await create(secondary, 'shared-secondary')
      const snapshot = caller => ctx.skills.snapshot({ cwd: caller.session.header.cwd, scope: caller })
      for (const caller of [agent, separate]) {
        const { skills } = await snapshot(caller)
        const names = skills.map(skill => skill.name)
        assert.ok(names.includes(own))
        assert.ok(names.includes(privateSkill))
        assert.ok(!names.includes(other))
        assert.ok(!names.includes(excluded))
      }
      const { skills: project } = await snapshot(agent)
      const { skills: bundled } = await snapshot(separate)
      if (profileSkills[profile].includes(intake)) {
        assert.equal(project.find(skill => skill.name === intake).description, `Project override for ${profile}`)
        assert.equal(bundled.find(skill => skill.name === intake).source, 'bundled')
      }

      const callSkill = async name => {
        const result = await ctx.tools.execute({ agent: separate, signal: new AbortController().signal,
          calls: [{ type: 'tool-call', name: 'skill', id: crypto.randomUUID(), arguments: JSON.stringify({ name }) }] })
        return result.results[0].result
      }
      assert.match((await callSkill(privateSkill)).error.message, /not available for model invocation/u)
      for (const name of profileSkills[profile]) {
        assert.equal((await callSkill(name)).error, undefined, name)
      }

      async function run(caller) {
        const previous = adapter.requests.length
        caller.followup(user('Continue GIS work.'))
        await caller.whenIdle()
        assert.equal(adapter.requests.length - previous, 1, 'simple turn uses one non-title provider request')
        const request = adapter.requests.at(-1)
        if (count !== undefined) assert.equal(request.tools.length, count)
        assert.equal(request.tools.some(tool => /planning/u.test(tool.name)), false)
        return request.messages.filter(message => message.source?.kind === 'skill-catalog' && !message.source.superseded)
      }
      const first = await run(agent)
      assert.equal(first.length, 1)
      assert.deepEqual(await run(agent), first)
      compact(agent.session, first[0])
      const recovered = await run(agent)
      assert.equal(recovered.length, 1)
      assert.notEqual(recovered[0].id, first[0].id)
      const secondaryCatalog = JSON.stringify(await run(separate))
      for (const name of profileSkills[profile]) {
        assert.ok(secondaryCatalog.includes(name), name)
      }
      for (const name of new Set(Object.values(profileSkills).flat())) {
        if (!profileSkills[profile].includes(name)) assert.ok(!secondaryCatalog.includes(name), name)
      }
      assert.ok(!secondaryCatalog.includes(other))
      assert.ok(!secondaryCatalog.includes(excluded))
      assert.ok(!secondaryCatalog.includes(privateSkill))
      assert.ok(!secondaryCatalog.includes('Project override'))
      separate.followup(user('/' + privateSkill))
      await separate.whenIdle()
      const request = adapter.requests.at(-1)
      const invocation = request.messages.find(message =>
        message.source?.kind === 'skill-invocation' && message.source.name === privateSkill)
      assert.match(JSON.stringify(invocation.content), /gis-doctor\/cli\.mjs/u)

    }
  } finally {
    for (const { ctx, handles } of held.reverse()) {
      for (const handle of handles.reverse()) await handle.dispose()
      await ctx.fiber.dispose()
    }
    for (const [i, key] of keys.entries()) {
      if (saved[i] === undefined) delete process.env[key]
      else process.env[key] = saved[i]
    }
  }
})
