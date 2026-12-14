import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runProfile } from '../../../../apps/cli/lib/profile-boot.js'
import { loadLayeredEnv } from '../../../../packages/boot/app-boot/lib/index.js'
import { SessionId } from '../../../../packages/core/session/lib/index.js'
import { checkSkill } from '../../../../scripts/gis-skills/check-skills.mjs'

const defaultSkills = ['skill-crs-and-measurements', 'skill-geodata-intake', 'skill-map-delivery-qc']
const coreSkills = [...defaultSkills, 'skill-vector-overlay-topology']
const rasterSkills = [...defaultSkills, 'skill-raster-fullscene-qc', 'skill-raster-nodata-masks']
const terrainSkills = [...rasterSkills, 'skill-watershed-exploration']
const remoteSkills = [...rasterSkills, 'skill-forest-canopy-monitoring']
const diagnosis = 'skill-gis-environment-diagnosis'
const skillRoot = new URL('../../../../skills/', import.meta.url)
const waveOne = [...new Set([...coreSkills, ...terrainSkills, ...remoteSkills])].sort()

test('Wave 1 has eight portable documents within the description and body budgets', async () => {
  assert.equal(waveOne.length, 8)
  for (const name of waveOne) {
    const folder = new URL(name + '/', skillRoot)
    assert.deepEqual(await readdir(folder), ['SKILL.md'])
    const text = await readFile(new URL('SKILL.md', folder), 'utf8')
    const result = checkSkill(text, name)
    assert.ok(result.descriptionChars >= 70 && result.descriptionChars <= 110, name)
    assert.ok(result.modelVisible, name)
    assert.doesNotMatch(text, /@deepseek-ai\/|(?:\x60|\b)(?:vector|raster|hydro|three_d|map)\.[a-z_]+/u, name)
  }
})

test('offline DSH admission filters all eight Skills by Profile and honors project precedence', async t => {
  const root = await mkdtemp(join(tmpdir(), 's9-skills-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const copied = join(root, 'bundled')
  await cp(skillRoot, copied, { recursive: true })
  await mkdir(join(copied, diagnosis))
  await writeFile(join(copied, diagnosis, 'SKILL.md'),
    `---\nname: ${diagnosis}\ndescription: Fixture only\ndisable-model-invocation: true\nuser-invocable: true\n---\nDiagnostic.\n`)
  const keys = ['GIS_WORKSPACE_ROOT', 'GIS_SKILLS_ROOT', 'DSH_HOME', 'DSH_TELEMETRY_DISABLED']
  const saved = keys.map(key => process.env[key])
  try {
    process.env.DSH_TELEMETRY_DISABLED = '1'
    for (const [profile, expected] of [['gis-core', coreSkills], ['gis-terrain-hydro', terrainSkills],
      ['gis-remote-sensing', remoteSkills]]) {
      const workspace = join(root, profile)
      const project = join(workspace, 'project')
      const projectSkill = join(project, 'skills', 'skill-geodata-intake')
      await mkdir(projectSkill, { recursive: true })
      await writeFile(join(projectSkill, 'SKILL.md'),
        '---\nname: skill-geodata-intake\ndescription: Project override\n---\nProject intake instructions.\n')
      process.env.GIS_WORKSPACE_ROOT = workspace
      process.env.GIS_SKILLS_ROOT = copied
      process.env.DSH_HOME = join(workspace, 'dsh')
      const patchFiles = []
      const launchProfile = profile === 'gis-remote-sensing' ? 'gis-terrain-hydro' : profile
      if (profile === 'gis-remote-sensing') {
        const config = { id: profile, name: 'GIS remote sensing', plugins: [
          { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem',
            config: { includeDefaultRoots: false, watchFollowSymlinks: false, workspaceSkillRoot: workspace } },
          { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill',
            config: { sessionWorkspaceOnly: true, modelSkillAllowlist: expected, userSkillAllowlist: [...expected, diagnosis] } },
          { id: 'skill-gis-bundled', name: '@deepseek-ai/dsh-skill-gis-bundled',
            config: { skillsRoot: copied, allowlist: [...expected, diagnosis] } },
        ] }
        const patch = join(workspace, 'remote.json')
        await writeFile(patch, JSON.stringify([
          { id: 'agent-preset-registry', config: { default: profile } },
          { id: 'preset-gis-terrain-hydro', config },
          { id: 'gis-context-bridge', disabled: true },
        ]))
        patchFiles.push(patch)
      }
      const { ctx } = await runProfile({ environment: loadLayeredEnv('dsh'), profile: launchProfile, patchFiles,
        args: ['--port', '0', '--no-open'] })
      let handle
      try {
        handle = await ctx.agents.create({ sessionId: SessionId('wave-one'), meta: { cwd: project },
          agentOptions: { provider: 'offline', model: 'offline' },
          setup: agentCtx => ctx.agentPresets.mount(agentCtx).then(() => undefined) })
        const agent = handle.agent
        const { skills } = await ctx.skills.snapshot({ scope: agent, cwd: project })
        assert.deepEqual(skills.filter(skill => skill.invocation.modelInvocable).map(skill => skill.name).sort(),
          [...expected].sort(), profile)
        assert.equal(skills.find(skill => skill.name === diagnosis)?.invocation.modelInvocable, false)
        assert.equal(skills.find(skill => skill.name === 'skill-geodata-intake')?.description, 'Project override')
        for (const name of expected) {
          const { results } = await ctx.tools.execute({ agent, signal: AbortSignal.timeout(10000), calls: [
            { type: 'tool-call', name: 'skill', id: crypto.randomUUID(), arguments: JSON.stringify({ name }) },
          ] })
          assert.equal(results[0].result.isError, false, name)
        }
        const { results } = await ctx.tools.execute({ agent, signal: AbortSignal.timeout(10000), calls: [
          { type: 'tool-call', name: 'skill', id: crypto.randomUUID(), arguments: JSON.stringify({ name: diagnosis }) },
        ] })
        assert.equal(results[0].result.isError, true)
      } finally {
        await handle?.dispose()
        await ctx.fiber.dispose()
      }
    }
  } finally {
    for (const [index, key] of keys.entries()) {
      if (saved[index] === undefined) delete process.env[key]
      else process.env[key] = saved[index]
    }
  }
})
