/** Exercise the adapter refusal handlers without loading unrelated GIS runtimes. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import ts from 'typescript'
import { SandboxError } from '../../sandbox-runner/src/index.ts'

const gis = new URL('../../', import.meta.url)
const crs = SandboxError.fromDiagnostic({
  code: 'CRS_MISMATCH', phase: 'preflight', reason: 'MISMATCH', fieldRole: 'crs',
})
const processFailure = SandboxError.fromDiagnostic({ code: 'PROCESS_FAILED', phase: 'execute', reason: 'FAILED' })

const cases = [
  ['3d-analysis/src/runner.ts', 'measure'],
  ['3d-conversion/src/runner.ts', 'convert'],
  ['3d-conversion/src/runner.ts', 'convertSurface'],
  ['3d-digital-twin/src/index.ts', 'project'],
  ['3d-modeling/src/index.ts', 'clean'],
  ['3d-scene/src/index.ts', 'compose'],
  ['3d-tiles/src/index.ts', 'validate'],
  ['3d-web/src/index.ts', 'prepare'],
  ['coordinate/src/engine.ts', 'execute'],
  ['delivery-export/src/delivery.ts', 'deliverDag'],
  ['delivery-export/src/index.ts', 'execute'],
  ['ext-colmap/src/index.ts', 'inspect'],
  ['ext-earth-engine/src/artifacts.ts', 'stageExport'],
  ['ext-earth-engine/src/artifacts.ts', 'callback'],
  ['ext-grass-gis/src/runner.ts', 'filter'],
  ['ext-otb/src/runner.ts', 'filter'],
  ['ext-postgis/src/runner.ts', 'preflight'],
  ['ext-postgis/src/runner.ts', 'query'],
  ['ext-postgis/src/runner.ts', 'runJob'],
  ['ext-qgis-processing/src/index.ts', 'callback'],
  ['ext-rtklib/src/index.ts', 'position'],
  ['ext-saga-gis/src/runner.ts', 'filter'],
  ['ext-whitebox/src/runner.ts', 'filter'],
  ['geoai-lab/src/index.ts', 'execute'],
  ['geodesy-reference/src/index.ts', 'summarize'],
  ['gnss-processing/src/index.ts', 'inspect'],
  ['metadata-index/src/index.ts', 'acquire'],
  ['metadata-index/src/scientific.ts', 'inspectScientific'],
  ['network-access/src/runner.ts', 'access'],
  ['network-build/src/runner.ts', 'build'],
  ['network-route/src/runner.ts', 'route'],
  ['photo-quality/src/index.ts', 'summarize'],
  ['pointcloud-processing/src/runner.ts', 'run'],
  ...[
    'agriculture', 'atmosphere', 'coastal-ocean', 'cryosphere', 'ecosystem', 'flood', 'forestry',
    'geohazard', 'geology', 'inland-water', 'landcover', 'soil', 'urban', 'vegetation', 'wildfire',
  ].map(name => [`rs-app-${name}/src/index.ts`, 'execute']),
  ['rs-change/src/index.ts', 'inspect'],
  ['rs-classification/src/index.ts', 'transaction'],
  ['rs-detection/src/index.ts', 'detect'],
  ['rs-geometric/src/index.ts', 'inspect'],
  ['rs-hyperspectral/src/index.ts', 'match'],
  ['rs-lidar/src/index.ts', 'extract'],
  ['rs-products/src/index.ts', 'inspect'],
  ['rs-quality/src/index.ts', 'inspect'],
  ['rs-radiometry/src/index.ts', 'inspect'],
  ['rs-sar/src/index.ts', 'convert'],
  ['rs-segmentation/src/index.ts', 'segment'],
  ['rs-spatial-features/src/index.ts', 'extract'],
  ['rs-spectral/src/index.ts', 'inspect'],
  ['rs-thermal/src/index.ts', 'convert'],
  ['rs-time-series/src/index.ts', 'summarize'],
  ['spatial-join/src/engine.ts', 'execute'],
  ['stat-pattern/src/runner.ts', 'query'],
  ['stat-regression/src/runner.ts', 'run'],
  ['survey-adjustment/src/index.ts', 'adjust'],
  ['survey-engineering/src/index.ts', 'setout'],
  ['temporal-query/src/runner.ts', 'query'],
  ['temporal-query/src/runner.ts', 'runWorker'],
  ['time-cube/src/runner.ts', 'aggregate'],
  ['trajectory/src/runner.ts', 'prepare'],
  ['vector-geometry/src/engine.ts', 'execute'],
]

const domainError = class extends Error {}
const scope = {
  SandboxError, ExportError: domainError, ImageExportArtifactError: domainError,
  MatchError: domainError, ProductError: domainError, MetadataError: domainError,
  ProfileError: domainError, IndexError: domainError, published: true, preserve: false,
  evidence: {}, phase: 'sandbox', executed: false, qgis: false, operation: { admitted: true }, run: undefined,
  isRecipeError: () => false, receipt: value => value, job: { tick() {} },
  fail: (...args) => { throw new Error(args.join(': ')) },
}

function refusalHandler(file, operation) {
  const source = ts.createSourceFile(file, readFileSync(new URL(file, gis), 'utf8'), ts.ScriptTarget.Latest, true)
  const handlers = []
  function visit(node, owner) {
    if (ts.isFunctionLike(node)) owner = node.name?.getText(source) ?? 'callback'
    if (ts.isCatchClause(node) && owner === operation && node.variableDeclaration?.name.getText(source) === 'error'
        && node.block.getText(source).includes('SandboxError')) handlers.push(node.block)
    if (file === 'metadata-index/src/index.ts' && operation === 'acquire'
        && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && node.expression.name.text === 'catch' && node.arguments[0]?.getText(source).includes('current.signal.aborted')) {
      handlers.push(node.arguments[0].body)
    }
    ts.forEachChild(node, child => visit(child, owner))
  }
  visit(source)
  assert.equal(handlers.length, 1, `${file} ${operation} sandbox handler`)
  const handler = stripTypeScriptTypes(`async () => ${handlers[0].getText(source)}`)
  const fn = new Function('error', 'signal', ...Object.keys(scope), `return (${handler})()`)
  return (error, receiver = { state: {} }, signal = AbortSignal.abort()) =>
    fn.call(receiver, error, signal, ...Object.values(scope))
}

for (const [file, operation] of cases) {
  test(`${file} ${operation} preserves the Host refusal object`, async () => {
    const receive = refusalHandler(file, operation)
    for (const refusal of [crs, processFailure]) {
      await assert.rejects(receive(refusal), error => error === refusal)
    }
  })
}

test('coordinate points return the closed message and retry guidance', async () => {
  const receive = refusalHandler('coordinate/src/engine.ts', 'coordinateTransformPoints')
  assert.deepEqual(await receive(crs), {
    ok: false, error: { code: crs.code, message: crs.message, retryable: false },
  })
})

test('classification and temporal query retain the inspection requirement', async () => {
  for (const [file, operation, flag] of [
    ['rs-classification/src/index.ts', 'transaction', 'uncertain'],
    ['temporal-query/src/runner.ts', 'runWorker', 'unknownExit'],
  ]) {
    const receive = refusalHandler(file, operation)
    const runner = {}
    const refusal = new SandboxError('OUTCOME_UNKNOWN')
    await assert.rejects(receive(refusal, runner), error => error === refusal)
    assert.equal(runner[flag], true)
  }
})

test('extension trials retain the closed sandbox details in the failure receipt', async () => {
  const receive = refusalHandler('agent-plugin-creation/src/extension-trial.ts', 'runExtensionTrial')
  const failure = await receive(crs)
  assert.deepEqual(failure.error.sandboxDiagnostic, crs.diagnostic)
})

test('PostGIS retains its recovery requirement after a diagnostic from an admitted job', async () => {
  const runner = {}
  const receive = refusalHandler('ext-postgis/src/runner.ts', 'runJob')
  await assert.rejects(receive(crs, runner), error => error === crs)
  assert.equal(runner.recoveryRequired, true)
})
