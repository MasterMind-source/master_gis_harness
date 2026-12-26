import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test from 'node:test'
import { buildGates } from '../build.ts'
import { validateBuildLog } from './write-verification-report.mjs'

const cwd = resolve(import.meta.dirname, '../..')
const gates = buildGates(cwd, 'complete').map(gate => gate.label).reverse()
const passLines = gates.map(label => `run-gates: PASS ${label} (0.01s)`)
const summary = (passed = gates.length, failed = 0, skipped = 0) =>
  `run-gates: ${passed} passed, ${failed} failed, ${skipped} skipped in 0.52s.`
const validate = (...lines) => validateBuildLog(cwd, lines.join('\n'))

test('accepts a pass for every complete build gate in completion order', () => {
  assert.deepEqual(validate(...passLines, summary(), 'build: recorded 1 client artifact(s) with 0 public value(s)'), {
    status: 'PASS', gates,
  })
})

test('rejects a missing gate', () => {
  assert.equal(validate(...passLines.slice(1), summary()).status, 'FAIL')
})

test('rejects an extra gate', () => {
  assert.equal(validate(...passLines, 'run-gates: PASS extra gate (0.01s)', summary()).status, 'FAIL')
})

test('rejects a duplicate gate with the expected pass count', () => {
  assert.equal(validate(...passLines.slice(1), passLines[1], summary()).status, 'FAIL')
})

test('rejects replacing an expected gate with an unexpected gate', () => {
  assert.equal(validate(...passLines.slice(1), 'run-gates: PASS extra gate (0.01s)', summary()).status, 'FAIL')
})

test('rejects a final summary with a failure or a skip', () => {
  assert.equal(validate(...passLines, summary(), summary(gates.length, 1)).status, 'FAIL')
  assert.equal(validate(...passLines, summary(), summary(gates.length, 0, 1)).status, 'FAIL')
})

test('requires a final summary that counts all configured passes', () => {
  assert.equal(validate(...passLines).status, 'FAIL')
  assert.equal(validate(summary(), ...passLines).status, 'FAIL')
  assert.equal(validate(...passLines, summary(gates.length - 1)).status, 'FAIL')
})
