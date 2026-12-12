import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-ext-opendronemap'
const tool = 'ext.opendronemap.inspect_dataset'
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const sha = buffer => createHash('sha256').update(buffer).digest('hex')
const write = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n')

test('packed ODM dataset inspection runs in native DSH with only the ODM plugin loaded', async t => {
  const o = json('datasets.json')
  const workspace = resolve('workspace')
  const outside = resolve('outside')
  const runs = join(workspace, 'runs')
  const report = { status: 'FAIL', package: import.meta.resolve(pkg), network: Object.keys(networkInterfaces()), cases: {}, refusals: [] }
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_ODM_HOST_REPORT, report)
  })
  assert.deepEqual(report.network, ['lo'])
  mkdirSync(outside)
  const ownedInputs = [...new Set(o.registry.flatMap(dataset => dataset.images.map(image => image.path)))]
    .filter(ref => ref !== 'assets/linked.jpg')
  const assetHashes = () => Object.fromEntries(ownedInputs.map(ref => [ref, sha(readFileSync(join(workspace, ref)))]))
  report.inputBefore = assetHashes()
  symlinkSync(join(workspace, 'assets/control/control-3.jpg'), join(workspace, 'assets/linked.jpg'))
  const config = { workspaceRoot: workspace, runtimeRoot: process.env.GIS_ODM_RUNTIME, datasets: o.registry }
  const entries = [
    { id: 'session', name: '@deepseek-ai/dsh-session' },
    { id: 'session-projection', name: '@deepseek-ai/dsh-session-projection' },
    { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt' },
    { id: 'tools', name: '@deepseek-ai/dsh-tools' },
    { id: 'executor', name: '@deepseek-ai/dsh-tool-executor-native' },
    { id: 'subprocess', name: '@deepseek-ai/dsh-subprocess-local' },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { workspaceRoot: workspace, mode: 'workspace-write' } },
    { id: 'gis-ext-opendronemap', name: pkg, required: true, config },
  ]
  const profile = resolve('cordis.test.yml')
  write(profile, entries)
  ctx = await boot('gis-ext-opendronemap-fixture', profile, undefined, undefined, pathToFileURL(process.cwd() + '/').href)
  const gis = [...ctx.loader.entries()].filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name), [pkg])
  report.nativeEntries = [...ctx.loader.entries()].map(entry => entry.options.name)
  report.schemas = ctx.tools.schemas().map(item => item.name)
  assert.deepEqual(report.schemas, [tool])

  const agent = (id, cwd) => {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const current = agent('odm-fixture', workspace)
  const wrongScope = agent('outside-fixture', outside)
  const readOnly = agent('readonly-fixture', workspace)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  const request = (dataset_ref, output_name = 'refused') => ({ dataset_ref, output_name })
  let seq = 0
  const call = async (args, who = current, signal = new AbortController().signal) => {
    const reply = await ctx.tools.execute({ agent: who, signal, calls: [
      { type: 'tool-call', id: 'odm-' + (++seq), name: tool, arguments: JSON.stringify(args) },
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
  async function inspect(args) {
    const answer = await call(args)
    assert.equal(answer.isError, false, JSON.stringify(answer))
    const { value } = answer
    assert.equal(value.status, 'SUCCEEDED')
    assert.equal(value.odm_version, '3.6.2')
    assert.equal(value.scientific_validation, 'UNVERIFIED')
    assert.equal(value.dataset_ref, args.dataset_ref)
    const inventory = json(join(workspace, value.dataset_artifact_ref))
    const receipt = json(join(workspace, value.receipt_ref))
    assert.equal(receipt.call_id, value.call_id)
    assert.equal(receipt.session_id, current.id)
    assert.equal(receipt.backend.version, '3.6.2')
    assert.equal(receipt.execution.exit_code, 0)
    assert.deepEqual(receipt.execution.argv.slice(-4), ['--end-with', 'dataset', '--max-concurrency', '1'])
    assert.deepEqual(readdirSync(join(runs, args.output_name)).sort(), ['dataset.json', 'receipt.json'])
    for (const [name, metadata] of Object.entries(receipt.outputs)) {
      const bytes = readFileSync(join(runs, args.output_name, name))
      assert.equal(sha(bytes), metadata.sha256)
      assert.equal(bytes.length, metadata.bytes)
    }
    assert.equal(inventory.image_count, value.image_count)
    assert.equal(inventory.total_pixels, value.total_pixels)
    assert.deepEqual(inventory.images.map(image => [image.width, image.height]), o.expected[args.dataset_ref])
    assert.deepEqual(receipt.inputs.map(item => item.sha256), o.registry.find(item => item.id === args.dataset_ref).images.map(item => item.sha256))
    assert(inventory.images.every(image => Object.keys(image).sort().join(',') === 'height,name,width'))
    report.cases[args.output_name] = value
  }

  const control = request('control', 'control')
  await refuse('missing runs directory', 'PATH_DENIED', control)
  symlinkSync(outside, runs)
  try { await refuse('linked runs directory', 'PATH_DENIED', control) } finally { unlinkSync(runs) }
  assert.deepEqual(readdirSync(outside), [])
  mkdirSync(runs)
  await inspect(control)
  const brighton = o.registry.find(item => item.id === 'brighton').images
  await inspect({ ...request('brighton', 'brighton'), expected_inputs: [...brighton].reverse() })
  const captures = []
  const spawnBeforeSelection = ctx.subprocess.spawn
  ctx.subprocess.spawn = spec => {
    captures.push(spec.argv[0])
    return spawnBeforeSelection.call(ctx.subprocess, spec)
  }
  try {
    await refuse('missing screened image', 'INPUT_SELECTION_MISMATCH', {
      ...request('brighton'), expected_inputs: brighton.slice(1),
    })
    await refuse('duplicate screened image', 'INPUT_SELECTION_MISMATCH', {
      ...request('brighton'), expected_inputs: [brighton[1], ...brighton.slice(1)],
    })
    await refuse('wrong screened path', 'INPUT_SELECTION_MISMATCH', {
      ...request('brighton'), expected_inputs: [{ ...brighton[0], path: 'assets/overview.jpg' }, ...brighton.slice(1)],
    })
    await refuse('wrong revision', 'INPUT_SELECTION_MISMATCH', {
      ...request('brighton'), expected_inputs: [{ ...brighton[0], sha256: '0'.repeat(64) }, ...brighton.slice(1)],
    })
    await refuse('unapproved dataset with a screened set', 'PATH_DENIED', {
      ...request('unknown'), expected_inputs: brighton,
    })
    assert.deepEqual(captures, [])
    assert.deepEqual(readdirSync(runs).sort(), ['brighton', 'control'])
  } finally { ctx.subprocess.spawn = spawnBeforeSelection }

  for (const [kind, code] of Object.entries({
    corrupt: 'UNSUPPORTED_IMAGE', oversize: 'LIMIT_EXCEEDED', 'bad-hash': 'INPUT_CHANGED', linked: 'PATH_DENIED',
  })) await refuse(kind, code, request(kind))
  await refuse('unknown dataset', 'PATH_DENIED', request('data-from-model'))
  await refuse('occupied target', 'OUTPUT_CONFLICT', control)
  await refuse('other Session workspace', 'PATH_DENIED', request('control'), wrongScope)
  await refuse('read-only Session', 'PATH_DENIED', request('control'), readOnly)
  await refuse('output traversal', 'INVALID_DATASET', request('control', '../bad'))
  await refuse('arbitrary arguments', 'INVALID_DATASET', { ...request('control'), extra_argv: ['--end-with', 'opensfm'] })

  const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
  const controller = new AbortController()
  let exited, timer
  ctx.subprocess.spawn = spec => {
    const handle = spawn(spec)
    if (spec.argv[0] === '/usr/bin/bwrap') {
      exited = handle.waitForExit()
      timer = setTimeout(() => controller.abort(), 20)
    }
    return handle
  }
  try {
    const result = await call(request('brighton', 'cancelled'), current, controller.signal)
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
  try { await refuse('publication race', 'OUTPUT_CONFLICT', request('control', 'raced')) }
  finally { ctx.subprocess.spawn = spawn }
  assert.deepEqual(readdirSync(join(runs, 'raced')), [])

  const late = new AbortController()
  ctx.subprocess.spawn = spec => {
    const handle = spawn(spec)
    if (spec.argv[0] === '/usr/bin/mv') late.abort()
    return handle
  }
  try {
    const result = await call(request('control', 'late-cancel'), current, late.signal)
    assert.equal(result.isError, true)
    assert.match(JSON.stringify(result.content), /OUTPUT_COMMITTED.*runs\/late-cancel\/receipt.json/)
    const receipt = json(join(runs, 'late-cancel', 'receipt.json'))
    assert.equal(receipt.execution.state, 'completed')
    for (const [name, metadata] of Object.entries(receipt.outputs)) {
      assert.equal(sha(readFileSync(join(runs, 'late-cancel', name))), metadata.sha256)
    }
    report.lateCancellationReceipt = 'runs/late-cancel/receipt.json'
  } finally { ctx.subprocess.spawn = spawn }
  await refuse('late cancellation retained the output', 'OUTPUT_CONFLICT', request('control', 'late-cancel'))
  await inspect(request('control', 'retry'))
  assert.deepEqual(readdirSync(runs).sort(), ['brighton', 'control', 'late-cancel', 'raced', 'retry'])
  assert(!readdirSync(tmpdir()).some(name => name.startsWith('gis-ext-opendronemap-')))
  report.inputAfter = assetHashes()
  assert.deepEqual(report.inputBefore, report.inputAfter)
  report.clean = true
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  report.unloaded = true
  report.status = 'PASS'
})
