import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { checkSkill } from './check-skills.mjs'
import { profileSkills } from './profiles.mjs'

const name = 'skill-fixture'
const body = Array.from({ length: 30 }, () => '- Review evidence.').join('\n')
const fixture = (extra = '', description = 'Static description', content = body) =>
  `---\nname: ${name}\ndescription: ${description}\n${extra}---\n${content}\n`

test('reports visible and explicit user-only metadata', () => {
  assert.equal(checkSkill(fixture(), name).modelVisible, true)
  assert.equal(checkSkill(fixture('disable-model-invocation: true\nuser-invocable: true\n'), name).modelVisible, false)
})

test('GIS planning distinguishes file analysis from desktop project work', () => {
  const planning = 'skill-gis-task-planning'
  const text = readFileSync(new URL(`../../skills/${planning}/SKILL.md`, import.meta.url), 'utf8')
  assert.ok(profileSkills['gis-core'].includes(planning))
  assert.equal(checkSkill(text, planning).modelVisible, true)
  assert.ok(text.includes('只查询和启用当前步骤需要的能力。直接分析数据文件时，跳过桌面工程和显示环境检查。只有任务依赖工程内容或交互编辑时才检查这些条件。'))
})

test('GeoAI hardware guidance activates a deferred planner before using it', () => {
  const skill = 'skill-geoai-hardware-evaluation'
  const text = readFileSync(new URL(`../../skills/${skill}/SKILL.md`, import.meta.url), 'utf8')
  assert.equal(checkSkill(text, skill).modelVisible, true)
  assert.match(text, /geoai\.plan_hardware.*延迟工具.*gis_set_active_tools.*下一步调用/u)
})

test('Bridge detection guidance activates the deferred vision planner before requesting a scaffold', () => {
  const skill = 'skill-geoai-object-detection'
  const text = readFileSync(new URL(`../../skills/${skill}/SKILL.md`, import.meta.url), 'utf8')
  assert.equal(checkSkill(text, skill).modelVisible, true)
  assert.match(text, /geoai\.scaffold_vision.*延迟工具.*gis_set_active_tools.*下一步调用.*object_detection/u)
})

test('rejects legacy keys, draft vocabulary and implicit user-only admission', () => {
  assert.throws(() => checkSkill(fixture('disableModelInvocation: true\n'), name), /invalid frontmatter key/u)
  assert.throws(() => checkSkill(fixture('domain: gnss_geodesy\n'), name), /C11/u)
  assert.throws(() => checkSkill(fixture('disable-model-invocation: true\n'), name), /user-invocable/u)
})

test('rejects local paths and enforces the Unicode and line budgets', () => {
  assert.throws(() => checkSkill(fixture('', '图'.repeat(161)), name), /160/u)
  assert.throws(() => checkSkill(fixture('', 'Static', 'Short body'), name), /30–150/u)
  assert.throws(() => checkSkill(fixture('', 'Static', `${body}\n/home/test/input`), name), /local path/u)
})
