import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkSkill } from './check-skills.mjs'

const name = 'skill-fixture'
const body = Array.from({ length: 30 }, () => '- Review evidence.').join('\n')
const fixture = (extra = '', description = 'Static description', content = body) =>
  `---\nname: ${name}\ndescription: ${description}\n${extra}---\n${content}\n`

test('reports visible and explicit user-only metadata', () => {
  assert.equal(checkSkill(fixture(), name).modelVisible, true)
  assert.equal(checkSkill(fixture('disable-model-invocation: true\nuser-invocable: true\n'), name).modelVisible, false)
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
