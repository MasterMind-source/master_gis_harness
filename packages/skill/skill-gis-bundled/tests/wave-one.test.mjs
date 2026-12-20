import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import { runProfile } from '../../../../apps/cli/lib/profile-boot.js'
import { loadLayeredEnv } from '../../../../packages/boot/app-boot/lib/index.js'
import { SessionId } from '../../../../packages/core/session/lib/index.js'
import { checkSkill } from '../../../../scripts/gis-skills/check-skills.mjs'

import { profileSkills } from '../../../../scripts/gis-skills/profiles.mjs'
import * as bundled from '../src/index.ts'

const diagnosis = 'skill-gis-environment-diagnosis'
const skillRoot = new URL('../../../../skills/', import.meta.url)
const admitted = [...new Set(Object.values(profileSkills).flat())].sort()

test('Profiles admit twenty-six portable Skill documents within their model limits', async () => {
  assert.equal(admitted.length, 26)
  assert.ok(Object.values(profileSkills).every(skills => skills.length <= 10))
  for (const name of admitted) {
    const folder = new URL(name + '/', skillRoot)
    assert.deepEqual(await readdir(folder), ['SKILL.md'])
    const text = await readFile(new URL('SKILL.md', folder), 'utf8')
    const result = checkSkill(text, name)
    assert.ok(result.descriptionChars >= 70 && result.descriptionChars <= 110, name)
    assert.ok(result.modelVisible, name)
    assert.doesNotMatch(text, /@deepseek-ai\/|(?:\x60|\b)(?:vector|raster|hydro|three_d|map)\.[a-z_]+/u, name)
    if (name.startsWith('skill-geoai-')) assert.doesNotMatch(text, /RTX\s*4060|device\s*0|S3-\d+/iu, name)
  }
})

test('GeoAI guides expose only admitted summaries and open content on demand', async () => {
  for (const [profile, allowlist] of Object.entries(profileSkills)) {
    const ctx = new Context()
    try {
      await ctx.plugin(SkillRegistry)
      await ctx.plugin(bundled, { skillsRoot: fileURLToPath(skillRoot), allowlist })
      const names = allowlist.filter(name => name.startsWith('skill-geoai-')).sort()
      const skills = (await ctx.skills.snapshot()).skills.filter(skill => skill.name.startsWith('skill-geoai-'))
      assert.deepEqual(skills.map(skill => skill.name).sort(), names, profile)
      for (const summary of skills) {
        assert.equal(Object.hasOwn(summary, 'content'), false)
        assert.equal(summary.invocation.modelInvocable, true)
        const skill = await ctx.skills.get(summary.name)
        assert.match(skill.content, /^# /u)
      }
      const omitted = admitted.find(name => name.startsWith('skill-geoai-') && !names.includes(name))
      assert.equal(await ctx.skills.get(omitted), undefined)
    } finally {
      await ctx.fiber.dispose()
    }
  }
})

test('offline DSH admission filters all model Skills by Profile and honors project precedence', async t => {
  const root = await mkdtemp(join(tmpdir(), 's9-skills-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const copied = join(root, 'bundled')
  await cp(skillRoot, copied, { recursive: true })
  const keys = ['GIS_WORKSPACE_ROOT', 'GIS_SKILLS_ROOT', 'DSH_HOME', 'DSH_TELEMETRY_DISABLED']
  const saved = keys.map(key => process.env[key])
  try {
    process.env.DSH_TELEMETRY_DISABLED = '1'
    for (const [profile, expected] of Object.entries(profileSkills)) {
      const workspace = join(root, profile)
      const project = join(workspace, 'project')
      const override = expected[0]
      const projectSkill = join(project, 'skills', override)
      await mkdir(projectSkill, { recursive: true })
      await writeFile(join(projectSkill, 'SKILL.md'),
        `---\nname: ${override}\ndescription: Project override\n---\nProject instructions.\n`)
      process.env.GIS_WORKSPACE_ROOT = workspace
      process.env.GIS_SKILLS_ROOT = copied
      process.env.DSH_HOME = join(workspace, 'dsh')
      const { ctx } = await runProfile({ environment: loadLayeredEnv('dsh'), profile, patchFiles: [],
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
        assert.equal(skills.find(skill => skill.name === override)?.description, 'Project override')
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
