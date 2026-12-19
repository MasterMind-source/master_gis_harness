/** Host-side validation of the data-only rule-pack schema. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validRulePack } from '../src/rules.ts'

const good = { schemaVersion: 1, ruleSetId: 'local', rules: [
  { id: 'size', category: 'technical', type: 'png_dimensions', expected: { width: 10, height: 20 } },
  { id: 'title', category: 'technical', type: 'metadata_required', field: 'title', severity: 'warn' },
  { id: 'law', category: 'legal', type: 'human_review' },
] }

void test('admits limited declarative rules with explicit human review markers', () => {
  assert.equal(validRulePack(good), true)
})

void test('rejects unknown predicates, executable fields, duplicate IDs and legal claims', () => {
  for (const rule of [
    { id: 'x', category: 'technical', type: 'expression' },
    { ...good.rules[0], id: 'x', script: 'true' },
    { ...good.rules[2], id: 'x', result: 'PASS' },
    good.rules[0],
  ]) assert.equal(validRulePack({ ...good, rules: [...good.rules, rule] }), false)
})
