/** Stage untrusted build output with the independently distributed tool and no subprocess permission. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { addAuthoringFixture, fixture, run, signer } from '../../packages/gis/launcher-core/tests/release-fixture.mjs'

const windowsPython = process.platform === 'win32'
  ? ['--build-python', realpathSync(process.env.GIS_BUILD_PYTHON ?? join(process.env.pythonLocation, 'python.exe'))] : []

test('checkout staging includes selected preset support and materialized MCP dependencies', t => {
  const { root, checkout } = fixture(t)
  const connector = 'packages/mcp/mcp-qgis-desktop'
  const client = '@deepseek-ai/dsh-mcp-client'
  const resources = '@deepseek-ai/dsh-mcp-resources'
  const manifests = {
    'packages/preset/gis-context-bridge': { name: '@deepseek-ai/dsh-gis-context-bridge' },
    [connector]: { name: '@deepseek-ai/dsh-mcp-qgis-desktop', dependencies: { [client]: '*' } },
    [connector + '/node_modules/' + client]: { name: client, peerDependencies: { [resources]: '*' },
      peerDependenciesMeta: { [resources]: { optional: true } } },
    ['node_modules/' + resources]: { name: resources },
  }
  for (const [path, metadata] of Object.entries(manifests)) {
    mkdirSync(join(checkout, path), { recursive: true })
    writeFileSync(join(checkout, path, 'package.json'), JSON.stringify(metadata))
  }
  writeFileSync(join(checkout, 'packages/gis/bundle-manifest/packs/fixture.pack.json'), JSON.stringify({
    id: 'gis-pack-vector-data', supportPackages: ['gis-context-bridge'], mcpConnectors: ['mcp-qgis-desktop'],
  }))
  const stage = join(root, 'stage')
  run(signer, 'stage', checkout, join(root, 'archives'), stage)
  for (const [path, metadata] of Object.entries(manifests)) {
    assert.deepEqual(JSON.parse(readFileSync(join(stage, 'runtime', path, 'package.json'))), metadata)
  }
})

test('developer staging requires a regular prebuilt runner and signs only the imported catalog chunks', t => {
  const { root, checkout, marker } = fixture(t)
  const trusted = join(root, 'trusted')
  run(signer, 'test-build', trusted)
  const tool = join(trusted, 'scripts/gis-pack/sign.mjs')
  const archives = join(root, 'archives')
  const dev = 'gis-pack-geoai-dev'
  writeFileSync(join(archives, dev + '.dspack'), 'developer')
  const index = join(archives, 'sha256.json')
  writeFileSync(index, JSON.stringify({ ...JSON.parse(readFileSync(index)), [dev]: createHash('sha256').update('developer').digest('hex') }))
  writeFileSync(join(checkout, 'packages/gis/bundle-manifest/packs', dev + '.pack.json'),
    JSON.stringify({ id: dev, plugins: ['gis-plugin-catalog'] }))
  const catalog = join(checkout, 'packages/gis/plugin-catalog')
  const lib = join(catalog, 'lib')
  mkdirSync(lib)
  writeFileSync(join(catalog, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-gis-plugin-catalog', files: ['lib/*.js'],
    exports: { '.': { default: './lib/index.js' }, './contracts': { default: './lib/contracts.js' } },
  }))
  writeFileSync(join(lib, 'index.js'), 'import { data } from "./catalog.generated-current.js"\n')
  writeFileSync(join(lib, 'contracts.js'), 'export { data } from "./catalog.generated-current.js"\n')
  writeFileSync(join(lib, 'catalog.generated-current.js'), 'export const data = 1\n')
  writeFileSync(join(lib, 'catalog.generated-stale.js'), 'throw new Error()\n')
  addAuthoringFixture(checkout)
  const bin = join(checkout, 'node_modules/.bin/esbuild')
  mkdirSync(join(checkout, 'node_modules/.bin'))
  writeFileSync(bin, '#!/bin/sh\ntouch "' + marker + '"\nexit 1\n', { mode: 0o755 })
  const runner = join(checkout, 'scripts/gis-authoring/runner.bundle.mjs')
  const output = join(root, 'developer')
  const bytes = readFileSync(runner)
  run('--permission', '--allow-fs-read=*', '--allow-fs-write=*', tool,
    'stage', checkout, archives, output, '--include-dev')
  assert.equal(existsSync(marker), false)
  run(tool, 'test-sign', output, ...windowsPython)
  run(tool, 'test-verify', output)
  const { files } = JSON.parse(readFileSync(join(output, 'gis-release-manifest.v2.json')))
  assert.equal(files['runtime/scripts/gis-authoring/runner.bundle.mjs'], createHash('sha256').update(bytes).digest('hex'))
  assert.deepEqual(Object.keys(files).filter(file => file.startsWith('runtime/packages/gis/plugin-catalog/lib/')),
    ['catalog.generated-current.js', 'contracts.js', 'index.js'].map(name => 'runtime/packages/gis/plugin-catalog/lib/' + name))
})

const sha = bytes => createHash('sha256').update(bytes).digest('hex')

test('trusted desktop descriptor pins the doctor and the resolved hardware and host helpers', async t => {
  const { root } = fixture(t)
  for (const action of ['release-build', 'test-build']) {
    const trusted = join(root, action)
    const digest = run(signer, action, trusted, ...action === 'release-build' ? [join(root, 'publisher.key')] : [])
    const descriptor = readFileSync(join(trusted, 'launcher.json'))
    t.diagnostic(action + ' launcher.json bytes ' + descriptor.length)
    assert.ok(descriptor.length < 16 * 1024)
    assert.equal(sha(descriptor), digest)
    const { files } = JSON.parse(descriptor)
    assert.ok(!Object.keys(files).some(name => name.startsWith('python/') || name === 'python-runtime.json'))
    for (const name of ['scripts/gis-doctor/matrix.mjs', 'scripts/gis-doctor/capability-spec.json',
      'packages/gis/sandbox-runner/hardware/index.mjs',
      ...['files', 'extension', 'runner', 'scratch', 'thread_env'].map(name => 'packages/gis/sandbox-runner/host/' + name + '.py')]) {
      const bytes = readFileSync(join(trusted, name))
      assert.equal(files[name], sha(bytes))
      assert.deepEqual(bytes, readFileSync(new URL('../../' + name, import.meta.url)))
    }
    const require = createRequire(join(trusted, 'packages/gis/launcher-core/src/common.ts'))
    const hardware = require.resolve('@deepseek-ai/dsh-gis-sandbox-runner/hardware')
    assert.equal(hardware, join(trusted, 'packages/gis/sandbox-runner/hardware/index.mjs'))
    assert.equal(typeof (await import(pathToFileURL(hardware))).windowsPrivateStorage, 'function')
    for (const helper of ['files', 'runner']) {
      const file = join(dirname(hardware), '../host', helper + '.py')
      assert.equal(sha(readFileSync(file)), files['packages/gis/sandbox-runner/host/' + helper + '.py'])
    }
    assert.equal(typeof require(join(trusted, 'scripts/gis-doctor/matrix.mjs')).ociReady, 'function')
  }
})

test('staging and signing refuse nested links, including a valid internal dependency link', t => {
  const { source, root } = fixture(t)
  const runtime = join(source, 'runtime')
  const modules = join(runtime, 'node_modules/engine/node_modules')
  mkdirSync(modules)
  const link = join(modules, 'helper')
  const attempts = [
    ['../../helper', 'dir'], ['../../helper/index.js', 'file'], ['missing', 'file'], [root, 'junction'],
  ]
  for (const [target, type] of attempts) {
    symlinkSync(target, link, type)
    assert.throws(() => run(signer, 'stage', runtime, join(source, 'balanced'), join(root, 'out'), '--materialized', ...windowsPython),
      /Symlink in closure|reparse point/u)
    assert.throws(() => run(signer, 'test-sign', source, ...windowsPython), /Symlink in closure|reparse point/u)
    rmSync(link)
  }
  linkSync(join(runtime, 'package.json'), link)
  assert.throws(() => run(signer, 'test-sign', source, ...windowsPython), /Unsafe closure entry/u)
  assert.equal(existsSync(join(source, 'gis-release-manifest.v2.json')), false)
  assert.equal(existsSync(join(source, 'gis-release-manifest.v2.json.sig')), false)
})

test('publisher signing cannot bypass the materialized inventory by selecting checkout staging', t => {
  const { root, source, checkout } = fixture(t)
  const trusted = join(root, 'trusted')
  const key = join(root, 'publisher.key')
  run(signer, 'release-build', trusted, key)
  const tool = join(trusted, 'scripts/gis-pack/sign.mjs')
  const stage = join(root, 'release')
  run(tool, 'stage', checkout, join(source, 'balanced'), stage)
  assert.throws(() => run(tool, 'sign', stage, key, ...windowsPython), /Expected a materialized runtime closure/u)
  assert.equal(existsSync(join(stage, 'gis-release-manifest.v2.json.sig')), false)
})
