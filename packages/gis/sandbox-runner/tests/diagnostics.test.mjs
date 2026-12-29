/** Worker refusals cross the tool pipeline with only closed, validated details. */
import assert from 'node:assert/strict'
import childProcess, { execFileSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import './isolated-broker.mjs'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import {
  SandboxError, evaluateStatic, formatSandboxDiagnostic, isSandboxDiagnostic, parseSandboxDiagnostic, sandboxDiagnosticSchema,
} from '../src/index.ts'

const geometry = {
  code: 'HETEROGENEOUS_GEOMETRY', phase: 'preflight', reason: 'MIXED_FAMILIES', fieldRole: 'geometry',
  expected: 'Polygon', actual: 'LineString', featureOrdinal: 0,
}

test('Python and Node accept the same enumerations and numeric limits', () => {
  const schema = execFileSync(process.env.GIS_HOST_PYTHON ?? 'python3', [
    '-B', '-c', 'import json, runner; print(json.dumps(runner.DIAGNOSTIC_SCHEMA))',
  ], { cwd: join(import.meta.dirname, '../host'), encoding: 'utf8' })
  assert.deepEqual(JSON.parse(schema), sandboxDiagnosticSchema)
  for (const [key, rule] of Object.entries(sandboxDiagnosticSchema)) {
    if (Array.isArray(rule)) {
      for (const value of rule) assert.ok(isSandboxDiagnostic({ ...geometry, [key]: value }))
      continue
    }
    for (const value of [0, rule]) assert.ok(isSandboxDiagnostic({ ...geometry, [key]: value }))
    for (const value of [-1, rule + 1, 0.1, '1', false, NaN, Infinity, null]) {
      assert.equal(parseSandboxDiagnostic({ ...geometry, [key]: value }), undefined)
    }
  }
})

async function dispatchFailure(error) {
  const pipeline = new ToolExecutionPipeline({
    tools: {
      executable: () => ({ execute() { throw error } }),
      checkGuards: () => undefined,
    },
    waterfall: (...args) => args.at(-1)(),
  })
  const prepared = await pipeline.prepare({
    signal: new AbortController().signal, name: 'vector_geometry', callId: 'gis', arguments: {},
  })
  assert.equal(prepared.kind, 'dispatch')
  return (await pipeline.dispatch(prepared.exec)).result
}

test('tool dispatch trusts SandboxError and preserves readable details without publishing causes or arbitrary codes', async () => {
  const input = { ...geometry }
  const error = SandboxError.fromDiagnostic(input)
  input.actual = '/private/secret'
  assert.ok(error instanceof SandboxError)
  assert.ok(error instanceof HarnessError)
  assert.equal(error.name, 'SandboxError')
  assert.equal(error.retryPolicy, 'correct-input')
  assert.equal(error.phase, undefined)
  assert.deepEqual(error.diagnostic, geometry)
  assert.ok(Object.isFrozen(error.diagnostic))
  const message = 'HETEROGENEOUS_GEOMETRY — phase=preflight reason=MIXED_FAMILIES fieldRole=geometry '
    + 'expected=Polygon actual=LineString featureOrdinal=0. Correct the input before retrying.'
  assert.equal(error.message, message)
  assert.equal(formatSandboxDiagnostic(geometry), message)
  const result = await dispatchFailure(error)
  assert.deepEqual(result.error, { message, info: { name: 'SandboxError', code: geometry.code } })
  assert.deepEqual(result.content, [{ type: 'text', text: 'Error: ' + message }])
  const plain = Object.assign(new Error('ordinary failure'), { code: geometry.code })
  assert.equal((await dispatchFailure(plain)).error.info, undefined)
  const cause = new Error('Traceback /private/key')
  const denial = { code: 'RESOURCE_BUSY', requested: { cpuThreads: 2 }, available: { cpuThreads: 1 } }
  const busy = new SandboxError('RESOURCE_BUSY', denial, cause)
  assert.ok(SandboxError.isResourceBusy(busy))
  assert.equal(busy.cause, cause)
  assert.equal(busy.denial, denial)
  assert.equal(busy.phase, 'admission')
  assert.equal(busy.retryable, false)
  assert.equal(busy.retryPolicy, 'no-auto-retry')
  assert.doesNotMatch(JSON.stringify(await dispatchFailure(busy)), /Traceback|private|cpuThreads/)
  for (const code of ['CLEANUP_FAILED', 'OUTCOME_UNKNOWN', 'PUBLICATION_UNKNOWN']) {
    assert.ok(SandboxError.requiresInspection(new SandboxError(code)))
  }
})

test('layout, export and runtime failures render bounded measurements and result names', () => {
  assert.match(formatSandboxDiagnostic({
    code: 'LAYOUT_OVERFLOW', phase: 'layout', reason: 'LEGEND_OVERFLOW', actualMm: 72, availableMm: 50,
  }), /LAYOUT_OVERFLOW — phase=layout reason=LEGEND_OVERFLOW actualMm=72 availableMm=50/)
  const failure = SandboxError.fromDiagnostic({
    code: 'EXPORT_FAILED', phase: 'export', reason: 'EXPORT_RESULT', expected: 'Success', actual: 'FileError',
  })
  assert.match(failure.message, /expected=Success actual=FileError/)
  assert.equal(failure.retryPolicy, 'no-auto-retry')
  assert.match(formatSandboxDiagnostic({
    code: 'RUNTIME_FAILED', phase: 'execute', reason: 'NONZERO_EXIT', exitCode: 137,
  }), /exitCode=137/)
})

test('invalid data is discarded in full and cannot claim admission, cleanup, publication or retry authority', () => {
  const invalid = [
    null, [], 'RESOURCE_BUSY', {}, { code: geometry.code }, { ...geometry, reason: undefined },
    { ...geometry, code: 'TOP_SECRET' }, { ...geometry, reason: 'Traceback' }, { ...geometry, fieldRole: 'email' },
    { ...geometry, expected: '/private/file' }, { ...geometry, actual: 'secret feature value' },
    { ...geometry, actual: ['Point'] }, { ...geometry, ['__proto__']: 'secret' }, Object.create(geometry),
    ...['admission', 'cleanup', 'publish', 'commit'].map(phase => ({ ...geometry, phase })),
    ...['RESOURCE_BUSY', 'CLEANUP_FAILED', 'OUTCOME_UNKNOWN', 'PUBLICATION_UNKNOWN', 'OUTPUT_EXISTS']
      .map(code => ({ ...geometry, code })),
    ...['message', 'stderr', 'traceback', 'path', 'value', 'denial', 'cause', 'retryable', 'retryPolicy', 'quarantine']
      .map(key => ({ ...geometry, [key]: 'Traceback /private/secret' })),
  ]
  const fallback = new SandboxError('PROCESS_FAILED')
  for (const value of invalid) {
    assert.equal(isSandboxDiagnostic(value), false)
    assert.equal(parseSandboxDiagnostic(value), undefined)
    assert.equal(formatSandboxDiagnostic(value), fallback.message)
    const error = SandboxError.fromDiagnostic(value)
    assert.equal(error.message, fallback.message)
    assert.equal(error.code, fallback.code)
    assert.equal(error.retryPolicy, 'no-auto-retry')
    assert.equal(error.diagnostic, undefined)
    assert.equal(error.cause, undefined)
    assert.equal(SandboxError.isResourceBusy(error), false)
    assert.equal(SandboxError.requiresInspection(error), false)
  }
})

test('static evaluator success data cannot report cleanup and unrecognized failure codes stay private', async t => {
  const spawn = childProcess.spawn
  let status
  let error
  const mock = t.mock.method(childProcess, 'spawn', (command, args, options) => {
    assert.equal(args.at(-1), '--static-eval')
    return spawn(command, ['-IBc', `
import json, sys
sys.stdin.readline()
print(json.dumps(dict(error=sys.argv[1], evidence=None)))
sys.exit(int(sys.argv[2]))
`, error, String(status)], options)
  })
  syncBuiltinESMExports()
  t.after(() => {
    mock.mock.restore()
    syncBuiltinESMExports()
  })
  const request = { root: '/private', model: { path: 'test', sha256: '0'.repeat(64) } }
  for (const [exit, reported, code] of [
    [0, 'CLEANUP_FAILED', 'OUTPUT_QC_FAILED'],
    [1, 'INVALID_ARTIFACT', 'INVALID_ARTIFACT'],
    [1, 'PRIVATE_SECRET', 'OUTCOME_UNKNOWN'],
  ]) {
    status = exit
    error = reported
    await assert.rejects(evaluateStatic(request, AbortSignal.timeout(5000)), { code })
  }
})
