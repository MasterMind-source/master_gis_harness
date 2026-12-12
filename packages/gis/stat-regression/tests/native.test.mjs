import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, linkSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-stat-regression'
const tool = 'spatial.regression.fit'
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const sha = data => createHash('sha256').update(data).digest('hex')
const write = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n')

test('packed OLS capability runs independently in the native DSH host', async t => {
  const fixtures = json('requests.json')
  const workspace = resolve('workspace')
  const outside = resolve('outside')
  const runs = join(workspace, 'runs')
  const report = { status: 'FAIL', package: import.meta.resolve(pkg), network: Object.keys(networkInterfaces()), cases: {}, refusals: [] }
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_REGRESSION_HOST_REPORT, report)
  })
  assert.deepEqual(report.network, ['lo'])
  mkdirSync(outside)
  const target = join(workspace, 'assets/control.json')
  symlinkSync(target, join(workspace, 'assets/symlink.json'))
  copyFileSync(target, join(workspace, 'assets/linked-source.json'))
  linkSync(join(workspace, 'assets/linked-source.json'), join(workspace, 'assets/hardlink.json'))
  const inputHashes = () => Object.fromEntries(readdirSync(join(workspace, 'assets')).sort().map(name => [
    name, sha(readFileSync(join(workspace, 'assets', name))),
  ]))
  report.inputBefore = inputHashes()
  const config = { workspaceRoot: workspace, runtimeRoot: process.env.GIS_REGRESSION_RUNTIME }
  const entries = [
    { id: 'session', name: '@deepseek-ai/dsh-session' },
    { id: 'session-projection', name: '@deepseek-ai/dsh-session-projection' },
    { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt' },
    { id: 'tools', name: '@deepseek-ai/dsh-tools' },
    { id: 'executor', name: '@deepseek-ai/dsh-tool-executor-native' },
    { id: 'subprocess', name: '@deepseek-ai/dsh-subprocess-local' },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { workspaceRoot: workspace, mode: 'workspace-write' } },
    { id: 'gis-stat-regression', name: pkg, required: true, config },
  ]
  const profile = resolve('cordis.test.yml')
  write(profile, entries)
  ctx = await boot('gis-stat-regression-fixture', profile, undefined, undefined, pathToFileURL(process.cwd() + '/').href)
  const gis = [...ctx.loader.entries()].filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name), [pkg])
  report.nativeEntries = [...ctx.loader.entries()].map(entry => entry.options.name)
  report.schemas = ctx.tools.schemas().map(item => item.name)
  assert.deepEqual(report.schemas, [tool])

  const agent = (id, cwd) => {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const current = agent('regression-fixture', workspace)
  const wrongScope = agent('outside-fixture', outside)
  const readOnly = agent('readonly-fixture', workspace)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  const request = (data, output_name = 'refused', assumptions = fixtures.eligible) => ({
    model: 'ols_hc3', data, assumptions, alpha: 0.05, multiple_testing: 'holm_all_parameters', output_name,
  })
  const analytic = request(fixtures.control, 'control')
  let seq = 0
  const call = async (args, who = current, signal = new AbortController().signal) => {
    const reply = await ctx.tools.execute({ agent: who, signal, calls: [
      { type: 'tool-call', id: 'regression-' + (++seq), name: tool, arguments: JSON.stringify(args) },
    ] })
    assert.equal(reply.results.length, 1)
    return reply.results[0].result
  }
  async function refuse(label, code, args, who = current) {
    const result = await call(args, who)
    assert.equal(result.isError, true, JSON.stringify(result))
    assert.equal(result.value, undefined)
    assert.match(JSON.stringify(result.content), new RegExp(code))
    report.refusals.push({ label, code })
  }
  async function fit(args, eligible, rows, predictors) {
    const answer = await call(args)
    assert.equal(answer.isError, false, JSON.stringify(answer))
    const { value } = answer
    assert.equal(value.schema_id, 'regression-result/1')
    assert.equal(value.scientific_validation, 'UNVERIFIED')
    assert.equal(value.inference_eligible, eligible)
    assert.equal(value.n, rows)
    assert.equal(value.p, predictors)
    const destination = join(runs, args.output_name)
    assert.deepEqual(readdirSync(destination).sort(), ['coefficients.json', 'fit.json', 'fitted.csv', 'manifest.json', 'qc.json'])
    const receipt = json(join(workspace, value.receipt_ref))
    assert.equal(receipt.schema_id, 'regression-manifest/1')
    assert.equal(receipt.call_id, value.call_id)
    assert.equal(receipt.session_id, current.id)
    assert.equal(receipt.backend.version, '0.14.5')
    assert.equal(receipt.inputs.data.sha256, args.data.sha256)
    assert.equal(receipt.inputs.assumptions.sha256, args.assumptions.evidence.sha256)
    assert.equal(receipt.execution.exit_code, 0)
    for (const [name, metadata] of Object.entries(receipt.outputs)) {
      const bytes = readFileSync(join(destination, name))
      assert.equal(sha(bytes), metadata.sha256)
      assert.equal(bytes.length, metadata.bytes)
    }
    const fitDoc = json(join(workspace, value.fit_ref))
    assert.equal(fitDoc.ols_r2, value.ols_r2)
    assert.equal(fitDoc.out_of_sample_validation, 'NOT_RUN')
    const coefficients = json(join(destination, 'coefficients.json'))
    if (eligible) assert.equal(coefficients.covariance.length, predictors + 1)
    else {
      assert.equal(coefficients.covariance, null)
      for (const c of coefficients.coefficients) {
        for (const key of ['standard_error', 'raw_p', 'adjusted_p', 'ci']) assert.equal(c[key], null)
      }
    }
    report.cases[args.output_name] = value
    return coefficients.coefficients.map(c => c.estimate)
  }

  await refuse('missing runs directory', 'PATH_DENIED', analytic)
  symlinkSync(outside, runs)
  try { await refuse('linked runs directory', 'PATH_DENIED', analytic) } finally { unlinkSync(runs) }
  assert.deepEqual(readdirSync(outside), [])
  mkdirSync(runs)
  const beta = await fit(analytic, true, 8, 2)
  beta.forEach((value, i) => assert(Math.abs(value - [10, 2, -3][i]) < 1e-12))
  await fit(request(fixtures.noaa, 'noaa', fixtures.descriptive), false, 8, 2)
  await fit({ ...analytic, output_name: 'alpha-10', alpha: 0.1 }, true, 8, 2)
  await fit(request(fixtures.scale, 'scale'), true, 2000, 32)

  for (const [key, code] of Object.entries({
    rank: 'RANK_DEFICIENT', leverage: 'HC3_UNSTABLE', exact: 'HC3_UNSTABLE', condition: 'ILL_CONDITIONED',
    missing: 'MISSING_OR_INVALID_VALUE', duplicate: 'INVALID_SCHEMA', bad_shape: 'INVALID_SCHEMA',
    dup_key: 'INVALID_SCHEMA', bad_encoding: 'ENCODING_UNVERIFIED', large: 'RESOURCE_LIMIT',
  })) await refuse(key, code, request(fixtures[key]))
  await refuse('occupied target', 'OUTPUT_CONFLICT', analytic)
  await refuse('other Session workspace', 'PATH_DENIED', request(fixtures.control), wrongScope)
  await refuse('read-only Session', 'PATH_DENIED', request(fixtures.control), readOnly)
  for (const ref of ['assets/symlink.json', 'assets/hardlink.json', 'assets/../outside.json', 'https://example.invalid/data.json']) {
    await refuse(ref, 'PATH_DENIED', request({ ...fixtures.control, ref }))
  }
  await refuse('mismatched SHA-256', 'FILE_HASH_CHANGED', request({ ...fixtures.control, sha256: '0'.repeat(64) }))
  await refuse('mismatched assumptions', 'ASSUMPTIONS_UNVERIFIED',
    request(fixtures.control, 'refused', { ...fixtures.eligible, exogeneity: 'unknown' }))
  await refuse('repeated sampling', 'UNSUPPORTED_SAMPLING', request(fixtures.control, 'refused', fixtures.repeated))
  await refuse('invalid alpha', 'INVALID_SCHEMA', { ...request(fixtures.control), alpha: 1 })
  await refuse('unsupported model', 'ols_hc3', { ...request(fixtures.control), model: 'sar_ml' })
  await refuse('weights request', 'INVALID_SCHEMA', { ...request(fixtures.control), weights: fixtures.rank })
  await refuse('bad output name', 'INVALID_SCHEMA', { ...request(fixtures.control), output_name: '../escape' })

  const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
  const controller = new AbortController()
  let exited
  let timer
  ctx.subprocess.spawn = spec => {
    const handle = spawn(spec)
    if (spec.argv[0] === '/usr/bin/bwrap') {
      exited = handle.waitForExit()
      timer = setTimeout(() => controller.abort(), 50)
    }
    return handle
  }
  try {
    const result = await call(request(fixtures.scale, 'cancelled'), current, controller.signal)
    assert.equal(controller.signal.aborted, true)
    assert.equal(result.isError, true, JSON.stringify(result))
    assert.match(JSON.stringify(result.content), /CANCELLED|aborted/i)
    assert(exited && await exited)
    report.cancelledWorkerExited = true
  } finally {
    clearTimeout(timer)
    ctx.subprocess.spawn = spawn
  }

  ctx.subprocess.spawn = spec => {
    if (spec.argv[0] === '/usr/bin/mv') mkdirSync(join(runs, 'raced'))
    return spawn(spec)
  }
  try { await refuse('publication race', 'OUTPUT_CONFLICT', request(fixtures.control, 'raced')) }
  finally { ctx.subprocess.spawn = spawn }
  assert.deepEqual(readdirSync(join(runs, 'raced')), [])

  const late = new AbortController()
  ctx.subprocess.spawn = spec => {
    const handle = spawn(spec)
    if (spec.argv[0] === '/usr/bin/mv') late.abort()
    return handle
  }
  try {
    const result = await call(request(fixtures.control, 'late-cancel'), current, late.signal)
    assert.equal(result.isError, true)
    assert.match(JSON.stringify(result.content), /OUTPUT_COMMITTED.*runs\/late-cancel\/manifest.json/)
    const manifest = json(join(runs, 'late-cancel', 'manifest.json'))
    assert.equal(manifest.execution.state, 'completed')
    for (const [name, metadata] of Object.entries(manifest.outputs)) {
      assert.equal(sha(readFileSync(join(runs, 'late-cancel', name))), metadata.sha256)
    }
    report.lateCancellationReceipt = 'runs/late-cancel/manifest.json'
  } finally { ctx.subprocess.spawn = spawn }
  await refuse('late cancellation retained the published output', 'OUTPUT_CONFLICT', request(fixtures.control, 'late-cancel'))

  await fit(request(fixtures.control, 'retry'), true, 8, 2)
  assert.deepEqual(readdirSync(runs).sort(), ['alpha-10', 'control', 'late-cancel', 'noaa', 'raced', 'retry', 'scale'])
  assert(!readdirSync(tmpdir()).some(name => name.startsWith('gis-stat-regression-')))
  report.inputAfter = inputHashes()
  assert.deepEqual(report.inputBefore, report.inputAfter)
  report.clean = true

  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  report.unloaded = true
  report.status = 'PASS'
})
