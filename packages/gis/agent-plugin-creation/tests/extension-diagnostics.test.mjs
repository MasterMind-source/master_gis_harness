import assert from 'node:assert/strict'
import { test } from 'node:test'
import { extensionSchemas, parseExtensionContract } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { projectAuditDiagnostics, projectTrialDiagnostics, runExtensionTrial } from '../src/index.ts'
import { verifyExtensionValue } from '../src/extension-worker.ts'

const proof = '7'.repeat(64)
const hostPath = '/var/lib/host-private/keyring'
const privateKey = '-----BEGIN PRIVATE KEY-----\nTEST KEY MATERIAL\n-----END PRIVATE KEY-----'
const raw = `${hostPath}\n${privateKey}\n${proof}`
const finding = { rule: 'ENTRYPOINT', severity: 'error', file: '算法/worker.py', line: 3, detail: raw.repeat(1024) }

function failed(phase, code, audit) {
  return {
    passed: false, executed: false, trial_digest: proof,
    manifest_sha256: proof, request_sha256: proof, audit,
    error: { phase, code, detail: raw, cause: new Error(raw) },
  }
}

test('audit projection bounds the findings and keeps only safe candidate locations and fixed details', () => {
  const files = [hostPath, '../outside.py', 'C:\\host\\worker.py', 'file:///opt/runtime.py', `src/${proof}.py`,
    '.ssh/secret.py', 'a'.repeat(193) + '.py']
  const findings = [finding, ...files.map(file => ({ ...finding, file })),
    ...Array.from({ length: 24 }, () => finding)]
  const projected = projectAuditDiagnostics({ passed: false, findings })
  assert.equal(projected.selfRepair, 'once')
  assert.equal(projected.findings.length, 16)
  assert.deepEqual(projected.findings[0], {
    rule: 'ENTRYPOINT', severity: 'error', file: finding.file, line: 3,
    detail: 'Define one undecorated synchronous function taking exactly one request argument.',
  })
  assert.deepEqual(projected.findings.slice(1, 1 + files.length).map(item => item.file), files.map(() => '[redacted]'))
  const serialized = JSON.stringify(projected)
  assert.ok(Buffer.byteLength(serialized) < 8192)
  for (const value of [hostPath, privateKey, proof]) assert.ok(!serialized.includes(value))
  findings.push({ ...finding, rule: 'SECRET' })
  assert.equal(projectAuditDiagnostics({ passed: false, findings }).selfRepair, 'stop')
})

test('trial projection excludes evidence, unrecognized codes and free-text error fields', () => {
  const audit = { passed: false, findings: [finding] }
  const projected = projectTrialDiagnostics(failed('audit', 'AUDIT_REQUIRED', audit))
  assert.deepEqual(Object.keys(projected).sort(), ['audit', 'error', 'passed', 'selfRepair'])
  assert.deepEqual(Object.keys(projected.audit), ['findings'])
  assert.deepEqual(projected.error, {
    phase: 'audit', code: 'AUDIT_REQUIRED', detail: 'The candidate requires a passing audit.',
  })
  assert.equal(projected.selfRepair, 'once')
  assert.deepEqual(projectTrialDiagnostics({ passed: true, trial_digest: proof, readback: raw }), { passed: true })
  for (const code of [raw, 'constructor', 'UNRECOGNIZED_ERROR']) {
    const unknown = projectTrialDiagnostics(failed('sandbox', code))
    assert.equal(unknown.error.code, 'TRIAL_FAILED')
    assert.equal(unknown.selfRepair, 'stop')
    for (const value of [hostPath, privateKey, proof]) assert.ok(!JSON.stringify(unknown).includes(value))
  }
})

test('extension schema validation retains bounded keyword metadata for input and output contracts', () => {
  const schema = { type: 'object', properties: {
    radius: { type: 'number', minimum: 0, maximum: 10 },
    [hostPath]: { type: 'number', minimum: 0 },
  }, [raw]: 0 }
  assert.equal(parseExtensionContract(JSON.stringify(schema)), undefined)
  for (const [field, descriptor] of [
    ['schema', { schema, contract: {} }],
    ['contract.output_schema', { schema: { type: 'object' }, contract: { output_schema: schema } }],
  ]) {
    assert.throws(() => extensionSchemas(descriptor), {
      code: 'INVALID_MANIFEST',
      cause: { kind: 'UNSUPPORTED_SCHEMA_KEYWORD', field, keywords: ['maximum', 'minimum'] },
    })
  }
})

test('trial refusals retain unsupported schema keywords through model projection', async () => {
  const descriptor = {
    extension_id: 'trial-diagnostics', version: '1', capability_tags: ['test'], kind: 'operator',
    entrypoint: { runtime: 'python', module: 'sample.task', callable: 'run' },
    schema: { type: 'object' }, contract: {}, image_profile: 'cpu', created_at: '2026-12-20T01:00:00Z',
  }
  const schema = { type: 'object', properties: {
    radius: { type: 'number', minimum: 0, hostSecret: 0, [hostPath]: 0 },
  } }
  for (const [field, change] of [
    ['schema', { schema }],
    ['contract.output_schema', { contract: { output_schema: schema } }],
  ]) {
    const trial = await runExtensionTrial({ source: hostPath, descriptor: { ...descriptor, ...change }, params: {} })
    assert.equal(trial.passed, false)
    assert.equal(trial.executed, false)
    const schemaDiagnostic = { kind: 'UNSUPPORTED_SCHEMA_KEYWORD', field, keywords: ['minimum'] }
    assert.deepEqual(trial.error, { phase: 'contract', code: 'INVALID_MANIFEST', schemaDiagnostic })

    const projected = projectTrialDiagnostics(trial)
    assert.equal(projected.selfRepair, 'once')
    assert.deepEqual(projected.error.schemaDiagnostic, schemaDiagnostic)
    assert.match(projected.error.detail, /Remove unsupported JSON Schema keywords/)
    for (const value of [hostPath, 'hostSecret', 'stack', 'cause']) {
      assert.ok(!JSON.stringify(trial).includes(value))
      assert.ok(!JSON.stringify(projected).includes(value))
    }
  }
})

test('contract projection keeps recognized schema keywords and excludes arbitrary metadata', () => {
  const trial = failed('contract', 'INVALID_MANIFEST')
  trial.error.schemaDiagnostic = {
    kind: 'UNSUPPORTED_SCHEMA_KEYWORD', field: 'schema',
    keywords: ['minimum', hostPath, raw, 'hostSecret', 'minimum'], stack: new Error(raw).stack,
  }
  const projected = projectTrialDiagnostics(trial)
  assert.equal(projected.selfRepair, 'once')
  assert.equal(projected.error.code, 'INVALID_MANIFEST')
  assert.match(projected.error.detail, /object root.*oneOf.*additionalProperties.*enum\/const/)
  assert.deepEqual(projected.error.schemaDiagnostic, {
    kind: 'UNSUPPORTED_SCHEMA_KEYWORD', field: 'schema', keywords: ['minimum'],
  })
  for (const value of [hostPath, privateKey, proof, 'hostSecret', 'stack']) {
    assert.ok(!JSON.stringify(projected).includes(value))
  }
  trial.error.phase = 'cleanup'
  assert.equal(projectTrialDiagnostics(trial).error.schemaDiagnostic, undefined)
  trial.error.phase = 'contract'
  trial.error.schemaDiagnostic.field = hostPath
  assert.equal(projectTrialDiagnostics(trial).error.schemaDiagnostic, undefined)
})

test('cleanup, trust and security failures stop even alongside repairable findings', () => {
  const audit = { passed: false, findings: [finding] }
  const errors = [
    ['cleanup', 'CLEANUP_FAILED'], ['cleanup', 'PROCESS_FAILED'], ['sandbox', 'OUTCOME_UNKNOWN'],
    ['staging', 'KEY_INVALID'], ['sandbox', 'SIGNATURE_INVALID'], ['sandbox', 'REVOKED'], ['sandbox', 'EXTENSION_REVOKED'],
    ['sandbox', 'REVOCATION_INVALID'], ['staging', 'REVOCATION_IO'], ['sandbox', 'EXTENSION_REVOCATION_INVALID'],
    ['sandbox', 'EXTENSION_SNAPSHOT_INVALID'], ['staging', 'CAPABILITY_NOT_APPROVED'], ['audit', 'EXTENSION_AUDIT_FAILED'],
    ['contract', 'INVALID_PAYLOAD'], ['readback', 'SECRET_DENIED'], ['readback', 'OUTPUT_CHANGED'], ['sandbox', 'PATH_DENIED'],
  ]
  for (const [phase, code] of errors) {
    const receipt = projectTrialDiagnostics(failed(phase, code, audit))
    assert.equal(receipt.selfRepair, 'stop', code)
    assert.equal(receipt.error.phase, phase)
    assert.equal(receipt.error.code, code)
  }
  assert.match(projectTrialDiagnostics(failed('cleanup', 'PROCESS_FAILED')).error.detail, /verify cleanup/)
  assert.equal(projectTrialDiagnostics(failed('audit', 'AUDIT_REQUIRED')).selfRepair, 'stop')
  assert.equal(projectTrialDiagnostics(failed('sandbox', 'INVALID_MANIFEST')).selfRepair, 'stop')
  for (const [phase, code] of [['contract', 'INVALID_MANIFEST'], ['sandbox', 'PROCESS_FAILED'], ['readback', 'OUTPUT_QC_FAILED']]) {
    assert.equal(projectTrialDiagnostics(failed(phase, code)).selfRepair, 'once', code)
  }
})

test('trial readback distinguishes sensitive material from a candidate schema error', () => {
  const descriptor = {
    schema: { type: 'object' },
    contract: { output_schema: { type: 'object', additionalProperties: false } },
  }
  assert.throws(() => verifyExtensionValue(descriptor, { extra: privateKey }), { code: 'SECRET_DENIED' })
  assert.throws(() => verifyExtensionValue(descriptor, { extra: 'valid text' }), { code: 'OUTPUT_QC_FAILED' })
})
