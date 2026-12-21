// Run with node --test tests/flood.test.mjs after bundling. FLOOD_TARBALL selects an archived build.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { SandboxError } from '@deepseek-ai/dsh-gis-sandbox-runner'

const pkg = resolve(import.meta.dirname, '..')
const host = resolve(process.env.FLOOD_HOST ?? join(pkg, '../../..'))
const tool = 'hydro.flood_scenario'
const crs = 'EPSG:32632'
const seed = { x: 500015, y: 4499985, crs, source_ref: 'survey' }
const request = {
  model: 'connected_static_water_level', dem: 'basin.tif', target_water_level: 10, seed,
  vertical_reference: { vertical_unit: 'm', vertical_datum: 'local', horizontal_crs: crs, source_ref: 'fixture' },
  neighbourhood: 'eight_connected', mask_policy: 'preserve_dem_valid_mask', resource_profile: 'deployment_default',
}

function run(file, args, cwd, input) {
  return execFileSync(file, args, { cwd, input, timeout: 30000, encoding: 'utf8' }).trim()
}

async function mount(root, config) {
  const { boot } = await import(join(host, 'packages/boot/app-boot/lib/index.js'))
  const scope = join(root, 'node_modules/@deepseek-ai')
  const plugin = join(scope, 'dsh-gis-hydro-flood')
  mkdirSync(plugin, { recursive: true })
  const archive = process.env.FLOOD_TARBALL
    ? resolve(process.env.FLOOD_TARBALL)
    : join(root, run('npm', ['pack', '--offline', '--ignore-scripts', '--silent', '--pack-destination', root], pkg))
  run('tar', ['-xzf', archive, '--strip-components=1'], plugin)
  const manifest = JSON.parse(readFileSync(join(plugin, 'package.json'), 'utf8'))
  assert.equal(manifest.name, '@deepseek-ai/dsh-gis-hydro-flood')
  const patch = readFileSync(join(plugin, manifest.dsh.bundle.patch), 'utf8')
  assert.ok(patch.includes(`name: '${manifest.name}'`))
  assert.match(patch, /id: gis-hydro-flood\s+name: .*\s+disabled: true/)
  const services = [
    'core/session', 'session/session-projection', 'core/system-prompt', 'core/tools',
    'core/tool-executor-native', 'subprocess/subprocess-local', 'sandbox/sandbox-policy',
  ]
  function linkPackage(dir) {
    const { name } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    symlinkSync(dir, join(root, 'node_modules', name))
    return { name }
  }
  const entries = services.map(path => linkPackage(join(host, 'packages', path)))
  linkPackage(join(host, 'vendor/cordis'))
  linkPackage(join(host, 'vendor/schemastery'))
  linkPackage(join(host, 'packages/preset/gis-workbench-policy'))
  linkPackage(join(host, 'packages/subprocess/subprocess'))
  entries.find(entry => entry.name === '@deepseek-ai/dsh-sandbox-policy').config = { mode: 'workspace-write' }
  entries.push({ id: 'gis-hydro-flood', name: manifest.name, config })
  const path = join(root, 'cordis.yml')
  writeFileSync(path, JSON.stringify(entries))
  console.log({ archive, entry: join(plugin, manifest.main), gdal: config.gdalVersion })
  return boot('flood-test', path)
}

test('packed static flood scenario in Cordis', { timeout: 180000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'flood-host-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'workspace')
  mkdirSync(cwd)
  const python = process.env.FLOOD_PYTHON ?? '/usr/bin/python3'
  const grassBinary = process.env.FLOOD_GRASS ?? '/usr/bin/grass'
  const raster = (action, receipt) => run(python, ['-I', '-B', join(import.meta.dirname, 'dem.py'), action],
    cwd, JSON.stringify(receipt))
  const grassVersion = run(grassBinary, ['--config', 'version'], root)
  assert.equal(grassVersion, '8.4.1')
  const ctx = await mount(root, {
    python, grassBinary, grassVersion, gdalVersion: raster('create'), trustedRoots: [cwd],
    maxCells: 65536, maxFileBytes: 8 << 20, maxOutputBytes: 8 << 20, memoryBytes: 2 ** 31, timeoutMs: 30000,
  })
  try {
    const names = () => ctx.tools.schemas().map(schema => schema.name)
    assert.deepEqual(names(), [tool])
    console.log({ registered: names(), grassVersion })
    const session = ctx.sessions.create(undefined, { meta: { cwd } })
    async function call(id, changes = {}, raw) {
      const args = { ...request, output_dir: id, ...changes }
      const calls = [{ type: 'tool-call', id, name: tool, arguments: raw ?? JSON.stringify(args) }]
      const batch = await ctx.tools.execute({ calls, agent: { id: session.id, session, ctx }, signal: AbortSignal.timeout(35000) })
      assert.equal(batch.results.length, 1)
      return batch.results[0].result
    }

    for (const dem of ['basin', 'min', 'limit']) {
      await t.test(`GDAL readback of ${dem}`, async () => {
        const result = await call(dem, { dem: `${dem}.tif` })
        assert.equal(result.isError, false, JSON.stringify(result))
        const receipt = result.value
        assert.equal(receipt.source.path, `${dem}.tif`)
        assert.equal(receipt.tool, tool)
        assert.equal(receipt.callId, dem)
        assert.equal(receipt.sessionId, session.id)
        assert.equal(receipt.method, 'GRASS r.lake 8.4.1')
        assert.equal(receipt.qc.status, 'PASSED')
        assert.equal(receipt.qc.boundaryTruncated, true)
        console.log(raster('verify', receipt))
      })
    }

    const nonFinite = JSON.stringify({ ...request, output_dir: 'nan', target_water_level: 'NaN' })
    const invalid = [
      ['over', 'GRID'], ['over', 'GRID'], ['narrow', 'GRID'], ['short', 'GRID'],
      ['multi', 'GRID'], ['oblong', 'GRID'], ['empty', 'NO_DATA'], ['unreferenced', 'CRS'],
      ['missing', 'PATH_DENIED'], ['broken', 'BACKEND_FAILED'], ['link', 'PATH_DENIED'],
      ['../outside', 'PATH_DENIED'], ['/outside', 'PATH_DENIED'],
    ].map(([name, code]) => [name, code, { dem: `${name}.tif` }])
    invalid.push(
      ['output traversal', 'PATH_DENIED', { output_dir: '../escape' }],
      ['overwrite', 'OUTPUT_EXISTS', { output_dir: 'basin' }],
      ['seed CRS', 'GRID_MISMATCH', { seed: { ...seed, crs: 'EPSG:4326' } }],
      ['off centre', 'SEED_AMBIGUOUS', { seed: { ...seed, x: 500010 } }],
      ['outside', 'SEED_OUTSIDE_VALID_DOMAIN', { seed: { ...seed, x: -5 } }],
      ['nodata', 'SEED_OUTSIDE_VALID_DOMAIN', { seed: { ...seed, x: 500045, y: 4499965 } }],
      ['negative level', 'SEED_OUTSIDE_VALID_DOMAIN', { target_water_level: -1 }],
      ['equal level', 'SEED_OUTSIDE_VALID_DOMAIN', { target_water_level: 4 }],
      ['string level', 'INVALID_ARGS', { target_water_level: 'ten' }],
      ['NaN', 'INVALID_ARGS', {}, nonFinite.replace('"NaN"', 'NaN')],
    )
    const before = readdirSync(cwd)
    let overLimit
    for (const [i, [label, code, changes, raw]] of invalid.entries()) {
      await t.test(`reject ${label} (${i})`, async () => {
        const result = await call(`reject${i}`, changes, raw)
        assert.equal(result.isError, true)
        const error = result.error
        if (code === 'PATH_DENIED' || code === 'OUTPUT_EXISTS') {
          // The sandbox rejects the snapshot or destination before GRASS starts.
          assert.equal(error.message, new SandboxError(code).message)
        } else {
          assert.equal(error.info?.code ?? error.message.split(':')[0], code, JSON.stringify(error))
        }
        if (label === 'over') {
          overLimit ??= error
          assert.deepEqual(error, overLimit)
          console.log({ pixels: 257 * 256, error })
        }
        assert.deepEqual(readdirSync(cwd), before)
      })
    }
    assert.ok(!readdirSync(root).includes('escape'))
    const entry = [...ctx.loader.entries()].find(item => item.options.id === 'gis-hydro-flood')
    await entry.fiber.dispose()
    assert.deepEqual(names(), [])
    assert.equal((await call('removed')).isError, true)
    console.log({ afterDisposal: names() })
  } finally {
    await ctx.fiber.dispose()
  }
})
