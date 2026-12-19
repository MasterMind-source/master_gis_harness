/** Measure cold native GIS tool calls through the Loader, admission and L1_BWRAP. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { channel } from 'node:diagnostics_channel'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { arch, platform, release } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = fileURLToPath(new URL('../', import.meta.url))
const evidence = join(repo, '.tmp/codex')
const report = join(evidence, 'coldstart_before_after.json')
const tool = 'raster.band_statistics'
const fixture = join(repo, 'packages/gis/raster-algebra/tests/data/public/byte.tif')
const phases = ['loader', 'activation', 'first_call', 'prepare_lease', 'input_snapshot',
  'sandbox_spawn', 'python_boot_import', 'worker_execute', 'output_readback_settle', 'total']
const phaseTiming = channel('dsh.gis.coldstart')

async function sample(root) {
  const [
    { nativeHost }, { default: Loader }, { createScope }, { gateTool },
  ] = await Promise.all([
    import('./gis-data-contracts/native-host.mjs'), import('@deepseek-ai/cordis-plugin-loader'),
    import('@deepseek-ai/dsh-scope'), import('../packages/gis/plugin-activation/src/admission.ts'),
  ])
  const cleanup = []
  const ctx = await nativeHost({ after: dispose => cleanup.push(dispose) }, root)
  const session = ctx.sessions.create('cold-start', { meta: { cwd: root } })
  const agent = { id: session.id, session }
  const mountScope = Object.assign(inner => { agent.ctx = createScope(inner, agent).ctx }, { inject: ['tools'] })
  await ctx.plugin(mountScope)
  const observed = []
  const observe = event => observed.push(event)
  phaseTiming.subscribe(observe)
  try {
    const started = performance.now()
    await ctx.plugin(Loader, { baseUrl: pathToFileURL(repo).href })
    const id = await ctx.loader.create({
      name: './packages/gis/raster-statistics/src/index.ts',
      config: { python: '/usr/bin/python3', trustedRoots: [root], maxFileBytes: 2 ** 20, maxCells: 262144,
        maxOutputBytes: 2 ** 20, maxZones: 256, maxComparisons: 1000000, memoryBytes: 2 ** 30, timeoutMs: 30000 },
    })
    await ctx.loader.await()
    const row = ctx.loader.resolve(id)
    assert(row.fiber, 'The Loader did not mount raster-statistics')
    await row.fiber.await()
    phaseTiming.publish({ phase: 'loader', durationMs: performance.now() - started })

    const signal = AbortSignal.timeout(30000)
    const shadows = new WeakMap()
    const admission = gateTool(ctx, agent, tool, shadows)
    assert(admission.confirm(signal))
    const toolSet = await ctx.tools.resolve({ agent, signal, modelSelection: { provider: 'fixture', model: 'fixture' } })
    let output
    try {
      const admitted = ctx.tools.executable(tool, agent, toolSet)
      assert(admitted)
      assert.equal(shadows.get(admitted), ctx.tools.executable(tool))
      const reply = await ctx.tools.execute({
        agent, signal, toolSet,
        calls: [{ type: 'tool-call', name: tool, id: 'first-call',
          arguments: JSON.stringify({ input: 'byte.tif', bands: [1], output: 'stats.json' }) }],
      })
      output = reply.results[0].result
      assert.equal(output.isError, false, JSON.stringify(output.content))
    } finally {
      toolSet.dispose()
      admission.restore()
    }
    phaseTiming.publish({ phase: 'total', durationMs: performance.now() - started })
    const bytes = await readFile(join(root, 'stats.json'))
    assert.equal(createHash('sha256').update(bytes).digest('hex'), output.value.output.sha256)
    assert.equal(output.value.results.length, 1)
    assert.equal(observed.length, phases.length, JSON.stringify(observed))
    assert.equal(new Set(observed.filter(entry => entry.mode === 'L1_BWRAP').map(entry => entry.transactionId)).size, 1)
    assert.equal(observed.filter(entry => entry.mode === 'L1_BWRAP').length, 6)
    return Object.fromEntries(phases.map(phase => {
      const events = observed.filter(event => event.phase === phase)
      assert.equal(events.length, 1, phase)
      assert(Number.isFinite(events[0].durationMs) && events[0].durationMs >= 0, phase)
      return [phase, events[0].durationMs]
    }))
  } finally {
    phaseTiming.unsubscribe(observe)
    for (const dispose of cleanup.reverse()) await dispose()
  }
}

function percentiles(values) {
  const sorted = values.toSorted((a, b) => a - b)
  return { p50: sorted[Math.ceil(sorted.length * 0.5) - 1], p95: sorted[Math.ceil(sorted.length * 0.95) - 1] }
}

async function benchmark(mode, count) {
  assert(['before', 'after'].includes(mode), 'Expected before or after')
  assert(Number.isSafeInteger(count) && count >= 7 && count <= 100, 'Expected 7–100 cold runs')
  await mkdir(evidence, { recursive: true })
  const lane = await mkdtemp(join(evidence, 'gis-coldstart-'))
  try {
    const cache = join(lane, 'pycache')
    if (mode === 'before') await mkdir(cache, { mode: 0o700 })
    else execFileSync('/usr/bin/python3', ['-I', '-B', join(repo, 'packages/gis/sandbox-runner/host/prewarm.py'), cache,
      '--module', 'osgeo', '--module', 'numpy', '--app', join(repo, 'packages/gis/raster-statistics/src/files.py'),
      '--app', join(repo, 'packages/gis/raster-statistics/src/runtime.py')], { cwd: repo, timeout: 60000 })
    const samples = []
    for (let i = 0; i < count; ++i) {
      const root = await mkdtemp(join(lane, 'workspace-'))
      await copyFile(fixture, join(root, 'byte.tif'))
      const bytes = execFileSync(process.execPath, ['--import', 'tsx/esm', import.meta.filename, '--sample', root], {
        cwd: repo, encoding: 'utf8', timeout: 60000,
        env: { ...process.env, GIS_SANDBOX_MODE: 'L1_BWRAP', GIS_HOST_PYTHON: '/usr/bin/python3',
          GIS_SANDBOX_PYCACHE: cache, GIS_RESOURCE_BROKER_DB: join(root, 'broker.sqlite') },
      })
      samples.push(JSON.parse(bytes.trim().split('\n').at(-1)))
    }
    const distribution = Object.fromEntries(phases.map(phase => [phase, percentiles(samples.map(row => row[phase]))]))
    const previous = mode === 'after' ? await readFile(report, 'utf8').then(JSON.parse, error => {
      if (error.code !== 'ENOENT') throw error
      return {}
    }) : {}
    const result = {
      ...previous, tool, isolation: 'L1_BWRAP', unit: 'ms', percentileMethod: 'nearest-rank',
      [mode]: {
        revision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(),
        node: process.version, python: execFileSync('/usr/bin/python3', ['--version'], { encoding: 'utf8' }).trim(),
        platform: [platform(), arch(), release()].join(' '), samples, distribution,
      },
    }
    if (result.before && result.after) {
      result.delta = Object.fromEntries(phases.map(phase => [phase, {
        p50: result.after.distribution[phase].p50 - result.before.distribution[phase].p50,
        p95: result.after.distribution[phase].p95 - result.before.distribution[phase].p95,
      }]))
    }
    const pending = join(lane, 'report.json')
    await writeFile(pending, JSON.stringify(result, null, 2) + '\n')
    await rename(pending, report)
    console.log(JSON.stringify({ report, mode, count, distribution, delta: result.delta }, null, 2))
  } finally {
    await rm(lane, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const [mode = 'after', count = '9'] = process.argv.slice(2)
  if (mode === '--sample') console.log(JSON.stringify(await sample(resolve(count))))
  else await benchmark(mode, Number(count))
}
