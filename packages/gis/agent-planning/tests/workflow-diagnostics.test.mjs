import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseWorkflowV2, workflowDagRequests } from '../src/workflow-dag-contract.ts'
import { reportWorkflowSchemaValidation, reportWorkflowValidation, workflowDiagnosticReport } from '../src/workflow-diagnostics.ts'
import { WorkflowValidationError } from '../src/workflow-schema.ts'

test('output collisions retain both coordinates without rendering the path, key or cause', () => {
  const marker = 'private-output.tif'
  const error = new WorkflowValidationError({
    code: 'OUTPUT_PATH_CONFLICT', nodeId: 'files', port: 'image', source: 'scene', row: 5,
    path: marker, itemKey: '{"region":"private-region"}',
    conflict: { nodeId: 'prior', source: 'other', row: 3, itemKey: '{"region":"private-other"}' },
  }, { cause: new Error('private-cause') })
  const report = reportWorkflowValidation(error)
  assert.deepEqual(report.location, { nodeId: 'files', port: 'image', field: 'outputs', file: 'scene', row: 5 })
  assert.deepEqual(report.conflict, { nodeId: 'prior', file: 'other', row: 3 })
  assert.doesNotMatch(JSON.stringify(report), /private/u)
  assert.match(report.remediation, /distinct path/u)
})

test('schema and digest guidance uses schema positions and omits actual digests', () => {
  const error = new WorkflowValidationError({ code: 'INVALID_BATCH', path: 'params.batch.sources.private-name.columns' })
  const batch = reportWorkflowValidation(error)
  assert.deepEqual(batch.location, { field: 'params.batch' })
  assert.match(batch.remediation, /params\.batch on the collection input node/u)
  assert.match(batch.remediation, /sources to an object keyed by source name/u)
  assert.match(batch.remediation, /inline CSV text or object rows/u)
  assert.doesNotMatch(JSON.stringify(batch), /private-name/u)
  const drift = workflowDiagnosticReport('APPROVAL_DIGEST_MISMATCH')
  assert.match(drift.summary, /differ from the reviewed version/u)
  assert.match(drift.remediation, /fresh approval/u)
})

test('column-type recovery applies only to a missing source-backed port and omits private values', () => {
  const diagnostic = { code: 'MISSING_REQUIRED_INPUT', nodeId: 'files', source: 'survey', port: 'input_path',
    path: 'params.batch.sources.survey.columns.private-column', itemKey: 'private-key' }
  const report = reportWorkflowValidation(new WorkflowValidationError(diagnostic, { cause: new Error('private-cause') }))
  assert.deepEqual(report.location, { nodeId: 'files', file: 'survey', port: 'input_path', field: 'params.batch' })
  assert.match(report.remediation, /path for workspace-relative files or resource for resource identifiers/u)
  assert.doesNotMatch(JSON.stringify(report), /private/u)

  for (const other of [
    { ...diagnostic, source: undefined, path: undefined },
    { ...diagnostic, port: undefined, path: 'inputs' },
    { ...diagnostic, path: 'nodes.0.params' },
    { ...diagnostic, code: 'TYPE_MISMATCH' },
  ]) {
    const report = reportWorkflowValidation(new WorkflowValidationError(other))
    assert.doesNotMatch(report.remediation, /declare the mapped column/u)
  }
})

test('the broad JSON entry passes malformed v2 documents to the safe schema validator', () => {
  const workflow = {
    schemaVersion: 'private-version', workflowId: 'draft', name: 'Draft', revision: 1, assetSnapshotDigest: 'none',
    budget: { maxWallClockSec: 2, maxCpuThreads: 'private-cpu', maxRamMiB: 128, maxNodes: 2, maxFanOutItems: 1, allowGpu: false },
    nodes: [{ nodeId: 'reduce', kind: 'reduce', ui: { x: 'private-x', y: 0 },
      params: { strategy: 'numeric-summary', strategyVersion: 2, skipPolicy: { allowAllSkipped: 'private-policy' } } }],
    edges: [{ edgeId: 'edge', fromNodeId: 'reduce', toNodeId: 'other', fromPort: 'private port', toPort: 'input' }],
    'private-root': 'private-data',
  }
  const accepted = workflowDagRequests.validate.parse({ workflow })
  assert.throws(() => parseWorkflowV2(accepted.workflow), error => {
    assert.ok(error instanceof WorkflowValidationError)
    const report = reportWorkflowValidation(error)
    assert.deepEqual(report.location, { field: 'schemaVersion' })
    assert.deepEqual(report.issues.map(issue => issue.field), [
      'schemaVersion', 'budget.maxCpuThreads', 'nodes.0.params.skipPolicy.allowAllSkipped', 'nodes.0.ui.x',
      'edges.0.fromPort', undefined,
    ])
    assert.match(report.issues.at(-1).hint, /outside the schema/u)
    assert.doesNotMatch(JSON.stringify({ message: error.message, error, report }), /private/u)
    return true
  })
})

test('schema coordinates require actual array indices and allowlisted path segments', () => {
  const paths = [
    ['steps', '100', 'tool'],
    ['steps', 2, 'parameters', 'private-key', 'private-value'],
    ['steps', 3, 'parameters.callId'],
    ['source', 'sessionId.private-key'],
    ['binding', 'constructor'],
    ['private-root.version'],
  ]
  const issues = paths.map(path => ({ code: 'custom', path, message: 'private-message' }))
  const report = reportWorkflowSchemaValidation(issues, 'v1')
  assert.deepEqual(report.issues.map(issue => issue.field), [
    'steps', 'steps.2.parameters', 'steps.3', 'source', 'binding', undefined,
  ])
  assert.doesNotMatch(JSON.stringify(report), /private|constructor|100/u)
})
