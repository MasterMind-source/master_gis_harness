/** Load only the packed plugin and native providers from a built Harness checkout. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { load } from 'js-yaml'

const pkg = resolve(import.meta.dirname, '..')
const host = process.env.DSH_HOST_ROOT ?? resolve(pkg, '../../..')
const native = path => import(pathToFileURL(join(host, path, 'lib/index.js')))
const { Context } = await native('vendor/cordis')
const { Session, SessionId, SESSION_FORMAT_VERSION } = await native('packages/core/session')
const tool = 'map.compliance_check'

function unpack(root) {
  const tar = process.env.MAP_COMPLIANCE_TGZ ?? join(root, execFileSync('npm',
    ['pack', '--offline', '--ignore-scripts', '--silent', '--pack-destination', root],
    { cwd: pkg, encoding: 'utf8' }).trim())
  const scope = join(root, 'node_modules/@deepseek-ai')
  const dir = join(scope, 'dsh-gis-map-compliance')
  mkdirSync(dir, { recursive: true })
  execFileSync('tar', ['-xzf', tar, '--strip-components=1', '-C', dir])
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  const [{ insert: [entry] }] = load(readFileSync(join(dir, manifest.dsh.bundle.patch), 'utf8'))
  assert.equal(manifest.name, '@deepseek-ai/dsh-gis-map-compliance')
  assert.deepEqual(entry, { id: 'gis-map-compliance', name: manifest.name, disabled: true })
  for (const path of ['vendor/cordis', 'vendor/schemastery', 'packages/core/tools', 'packages/gis/sandbox-runner',
    'packages/gis/asset-registry', 'packages/gis/plugin-catalog',
    'packages/subprocess/subprocess', 'packages/subprocess/subprocess-local', 'packages/sandbox/sandbox-policy']) {
    const source = join(host, path)
    const { name } = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
    symlinkSync(source, join(root, 'node_modules', name))
  }
  console.log('Loading', tar, 'from', dir)
  return entry
}

export async function mount(t, root) {
  const entry = unpack(root)
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const profile = join(root, 'cordis.yml')
  await ctx.plugin((await native('vendor/loader')).default, { baseUrl: pathToFileURL(profile).href })
  for (const path of ['core/system-prompt', 'core/tools', 'core/tool-executor-native',
    'session/session-projection', 'subprocess/subprocess-local', 'sandbox/sandbox-policy']) {
    const mod = await native('packages/' + path)
    await ctx.plugin(mod.default ?? mod, path.endsWith('sandbox-policy') ? { mode: 'workspace-write' } : {})
  }
  const config = {
    python: '/usr/bin/python3', trustedRoots: [join(root, 'trusted')],
    qgisPrefix: '/usr', qgisVersion: process.env.QGIS_VERSION ?? 'unused',
    maxFileBytes: 8192, maxOutputBytes: 16384, maxZones: 1,
    memoryBytes: 2 ** 30, timeoutMs: 5000,
  }
  mkdirSync(config.trustedRoots[0])
  const schemas = () => ctx.tools.schemas().map(schema => schema.name)
  assert.deepEqual(schemas(), [])
  writeFileSync(profile, JSON.stringify([{ ...entry, disabled: false, config }]))
  await ctx.loader.root.update(load(readFileSync(profile, 'utf8')))
  await ctx.loader.await()
  assert.deepEqual(schemas(), [tool])

  let seq = 0
  async function call(cwd, args, signal = AbortSignal.timeout(10000)) {
    const id = 'check-' + ++seq
    const sessionId = SessionId('session-' + seq)
    const session = Session.create(sessionId, undefined, {
      version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 0, isSeeded: false, cwd,
    })
    const { results } = await ctx.tools.execute({
      agent: { ctx, session }, signal,
      calls: [{ type: 'tool-call', name: tool, id, arguments: JSON.stringify(args) }],
    })
    const { result } = results[0]
    if (!result.isError) {
      assert.equal(result.value.sessionId, sessionId)
      assert.equal(result.value.callId, id)
    }
    return result
  }
  return {
    call, config,
    checkBudgets() {
      const apply = ctx.loader.resolve(entry.id).fiber.runtime.callback
      for (const invalid of [{ maxFileBytes: 0 }, { maxOutputBytes: 1.5 }, { timeoutMs: 180001 },
        { memoryBytes: 2 ** 30 - 1 }, { maxZones: Number.MAX_SAFE_INTEGER }, { trustedRoots: ['/'] }]) {
        assert.throws(() => apply(ctx, { ...config, ...invalid }), /^Error: CONTRACT:/)
      }
    },
    async dispose() {
      await ctx.loader.resolve(entry.id).fiber.dispose()
      assert.deepEqual(schemas(), [])
      assert.equal((await call(root, {})).isError, true)
    },
  }
}
