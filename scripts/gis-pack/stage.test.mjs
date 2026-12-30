/** Stage untrusted build output with the independently distributed tool and no subprocess permission. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync,
  writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, sep } from 'node:path'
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

test('trusted desktop descriptor pins the compiled broker, hardware and host helpers', async t => {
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
      ...['files', 'extension', 'gpu_device', 'runner', 'scratch', 'thread_env'].map(name => 'packages/gis/sandbox-runner/host/' + name + '.py')]) {
      const bytes = readFileSync(join(trusted, name))
      assert.equal(files[name], sha(bytes))
      assert.deepEqual(bytes, readFileSync(new URL('../../' + name, import.meta.url)))
    }
    const require = createRequire(join(trusted, 'packages/gis/launcher-core/src/common.ts'))
    const hardware = require.resolve('@deepseek-ai/dsh-gis-sandbox-runner/hardware')
    assert.equal(hardware, join(trusted, 'packages/gis/sandbox-runner/hardware/index.mjs'))
    const broker = 'packages/gis/sandbox-runner/lib/resource-broker.mjs'
    assert.equal(sha(readFileSync(join(trusted, broker))), files[broker])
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

const builder = join(import.meta.dirname, 'stage.mjs')
const system = '@deepseek-ai/node-addon-system'
const host = process.platform + '-' + process.arch
const native = system + '-' + host
const foreign = system + '-' + (process.platform === 'linux' ? 'darwin' : 'linux') + '-' + process.arch
const runner = 'packages/gis/sandbox-runner'
const helpers = ['scripts/gis-doctor/matrix.mjs', 'scripts/gis-doctor/capability-spec.json', runner + '/hardware/index.mjs',
  ...['files', 'extension', 'gpu_device', 'runner', 'scratch', 'thread_env'].map(name => runner + '/host/' + name + '.py')]
const anchor = runner + '/hardware/release-spki.txt'
const closure = 'gis-runtime-closure.json'

function builtCheckout(t, dev = false) {
  const { root, checkout, marker } = fixture(t, '', dev)
  const archives = join(root, 'archives')
  const output = join(root, 'generated')
  const runtime = join(output, 'runtime')
  const generate = (...args) => run('--permission', '--allow-fs-read=*', '--allow-fs-write=*',
    builder, '--materialized', checkout, archives, output, ...args)
  function put(name, bytes, mode) {
    const path = join(checkout, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes, { mode })
    return path
  }
  const manifest = (path, name, fields = {}) => {
    const file = join(path, 'package.json')
    const original = existsSync(join(checkout, file)) ? JSON.parse(readFileSync(join(checkout, file))) : {}
    return put(file, JSON.stringify({ name, version: '1.0.0-rc.1', ...original, ...fields }, null, 2) + '\n')
  }
  for (const path of ['', 'apps/cli', 'packages/core/agent-loop', 'packages/gis/launcher-core',
    'packages/gis/bundle-manifest', 'packages/bundle/gis-core', 'node_modules/js-yaml', 'node_modules/helper']) {
    manifest(path, path.split('/').at(-1) || 'root')
  }
  if (dev) {
    for (const name of ['typescript', 'zod']) manifest('node_modules/' + name, name)
    manifest('packages/bundle/gis-dev-authoring', 'gis-dev-authoring')
  }
  const inert = 'require("node:fs").writeFileSync(' + JSON.stringify(marker) + ', "executed")'
  put('node_modules/helper/index.js', inert)
  for (const file of helpers) put(file, file.endsWith('.json') ? '{}' : inert)
  put(anchor, 'payload key')
  put('packages/gis/bundle-manifest/packs/fixture.pack.json', JSON.stringify({
    id: 'gis-pack-vector-data', supportPackages: ['gis-sandbox-runner'],
  }))
  const engine = manifest('node_modules/engine', 'engine', {
    dependencies: { helper: '1', [system]: '1', '@deepseek-ai/dsh-gis-sandbox-runner': 'workspace:*' },
    optionalDependencies: { portable: '1', 'wrong-cpu': '1' },
    scripts: { install: 'node ../helper/index.js' },
  })
  manifest('node_modules/portable', 'portable', { os: ['!other'], cpu: process.arch })
  manifest('node_modules/wrong-cpu', 'wrong-cpu', { cpu: ['!' + process.arch] })
  manifest(runner, '@deepseek-ai/dsh-gis-sandbox-runner', { files: ['hardware/*', 'host/*.py'] })
  const entry = 'node_modules/' + system
  const target = 'node_modules/' + native
  manifest(entry, system, { optionalDependencies: { [native]: '1', [foreign]: '1' } })
  put(entry + '/lib/index.js', inert)
  put(entry + '/lib/flock.js', inert)
  manifest('node_modules/' + foreign, foreign, { os: ['!' + process.platform], dependencies: { absent: '1' } })
  manifest(target, native, { os: [process.platform], cpu: [process.arch] })
  const launcher = put(target + '/bin/landlock-run', '#!/bin/sh\nexit 1\n', 0o755)
  const libc = process.platform === 'linux' && process.report.getReport().header.glibcVersionRuntime ? 'glibc' : 'musl'
  const addon = put(target + '/bin/' + (process.platform === 'linux' ? libc + '/' : '') + 'system.node', 'inert')
  const link = join(checkout, 'node_modules/@deepseek-ai/dsh-gis-sandbox-runner')
  symlinkSync(join(checkout, runner), link, 'junction')
  return { root, checkout, archives, marker, output, runtime, generate, manifest, put, launcher, addon, engine, link, target }
}

test('materialized host closure inventories original bytes and stages with the independent publisher', t => {
  const { root, checkout, marker, output, runtime, generate, link, target } = builtCheckout(t)
  const manifests = new Map()
  for (const dir of ['', 'node_modules/engine', 'node_modules/' + system, target, 'node_modules/' + foreign, runner]) {
    const file = join(dir, 'package.json')
    manifests.set(file, readFileSync(join(checkout, file)))
  }
  generate('--target', host)
  assert.equal(lstatSync(link).isSymbolicLink(), true)
  assert.equal(existsSync(marker), false)
  const spec = JSON.parse(readFileSync(join(runtime, closure)))
  const { packages, files, ...header } = spec
  assert.deepEqual(header, { format: 'gis-runtime-closure.v1', platform: process.platform, arch: process.arch,
    nodeVersion: process.versions.node, nodeAbi: process.versions.modules })
  const inventory = {}
  for (const file of readdirSync(output, { recursive: true })) {
    const path = join(output, file)
    const stat = lstatSync(path)
    assert.ok(stat.isDirectory() || (stat.isFile() && stat.nlink === 1), file)
    if (!stat.isFile() || !file.startsWith('runtime' + sep)) continue
    const name = file.slice(8).split(sep).join('/')
    if (name !== closure) inventory[name] = sha(readFileSync(path))
  }
  assert.deepEqual(files, inventory)
  for (const file of helpers) assert.equal(files[file], sha(readFileSync(join(checkout, file))))
  assert.equal(files['node_modules/@deepseek-ai/dsh-gis-sandbox-runner/package.json'], files[runner + '/package.json'])
  assert.ok(!Object.keys(files).some(name => name.endsWith('release-spki.txt')))
  for (const [file, bytes] of manifests) {
    assert.deepEqual(readFileSync(join(checkout, file)), bytes)
    if (!file.includes(foreign)) assert.deepEqual(readFileSync(join(runtime, file)), bytes)
  }
  for (const name of [foreign, 'wrong-cpu']) assert.equal(existsSync(join(runtime, 'node_modules', name)), false)
  for (const name of [native, 'portable', 'helper', '@deepseek-ai/dsh-gis-sandbox-runner']) {
    assert.deepEqual(packages['node_modules/' + name + '/package.json'], { name, version: '1.0.0-rc.1' })
  }
  const require = createRequire(join(runtime, 'node_modules', system, 'lib/index.js'))
  assert.equal(require.resolve(native + '/package.json'), join(runtime, target, 'package.json'))
  const trusted = join(root, 'publisher')
  run(signer, 'release-build', trusted, join(root, 'publisher.key'))
  const stage = join(root, 'stage')
  run(join(trusted, 'scripts/gis-pack/sign.mjs'), 'stage', runtime, join(output, 'balanced'), stage, '--materialized', ...windowsPython)
  assert.deepEqual(readFileSync(join(stage, 'runtime', anchor)), readFileSync(join(trusted, anchor)))
  assert.deepEqual(readFileSync(join(stage, 'runtime', closure)), readFileSync(join(runtime, closure)))
  assert.equal(existsSync(marker), false)
})

test('pnpm workspace links retain native bin files and nested dependency versions without linking the output', t => {
  const { checkout, runtime, generate, manifest, put, target } = builtCheckout(t)
  const entry = 'node_modules/' + system
  manifest(entry, system, { files: ['lib/'], optionalDependencies: { [native]: 'workspace:~', [foreign]: 'workspace:~' } })
  manifest(target, native, { files: ['bin/'] })
  const workspace = join(checkout, 'native/system/packages')
  const links = join(workspace, 'entry/node_modules/@deepseek-ai')
  mkdirSync(workspace, { recursive: true })
  renameSync(join(checkout, entry), join(workspace, 'entry'))
  mkdirSync(links, { recursive: true })
  symlinkSync(join(workspace, 'entry'), join(checkout, entry), 'junction')
  for (const name of [native, foreign]) {
    const path = join(workspace, name.slice(system.length + 1))
    renameSync(join(checkout, 'node_modules', name), path)
    symlinkSync(path, join(workspace, 'entry/node_modules', name), 'junction')
  }
  manifest('node_modules/portable', 'portable', { dependencies: { helper: '2' } })
  manifest('node_modules/portable/node_modules/helper', 'helper', { version: '2.0.0', dependencies: { portable: '1' } })
  put('node_modules/portable/node_modules/helper/index.js', 'module.exports = 2')
  generate()
  const { packages, files } = JSON.parse(readFileSync(join(runtime, closure)))
  assert.equal(packages['node_modules/helper/package.json'].version, '1.0.0-rc.1')
  assert.equal(packages['node_modules/portable/node_modules/helper/package.json'].version, '2.0.0')
  assert.ok(files[target + '/bin/landlock-run'])
  assert.ok(!Object.keys(files).some(file => file.includes(foreign)))
  assert.ok(lstatSync(join(runtime, target)).isDirectory())
  assert.ok(lstatSync(join(checkout, entry)).isSymbolicLink())
})

test('missing or unreachable native artifacts abort generation without a partial output', t => {
  const { checkout, generate, output, launcher, addon, manifest, target } = builtCheckout(t)
  if (process.platform === 'linux') {
    rmSync(launcher)
    assert.throws(generate, /Missing or unusable target native binary .*landlock-run/u)
    assert.equal(existsSync(output), false)
    writeFileSync(launcher, 'inert', { mode: 0o755 })
  }
  if (process.platform !== 'win32') {
    writeFileSync(addon, '')
    assert.throws(generate, /Missing or unusable target native binary .*system.node/u)
    writeFileSync(addon, 'inert')
    manifest(target, native, { exports: { '.': './index.js' } })
    assert.throws(generate, /ERR_PACKAGE_PATH_NOT_EXPORTED/u)
  }
  manifest(target, native, { cpu: ['!' + process.arch] })
  assert.throws(generate, /Package target mismatch/u)
  rmSync(join(checkout, target), { recursive: true })
  assert.throws(generate, /Missing runtime dependency/u)
  assert.equal(existsSync(output), false)
})

test('target filtering cannot discard a required package or malformed constraints', t => {
  const { generate, manifest, output } = builtCheckout(t)
  assert.throws(() => generate('--target', 'linux-ia32'), /Target must match/u)
  manifest('node_modules/wrong-cpu', 'wrong-cpu', { cpu: [] })
  assert.throws(generate, /Invalid package cpu constraint/u)
  manifest('node_modules/wrong-cpu', 'wrong-cpu', { cpu: 'other' })
  manifest('node_modules/helper', 'helper', { os: 'other' })
  assert.throws(generate, /Package target mismatch helper/u)
  assert.equal(existsSync(output), false)
})

test('legacy sub-entries stay byte-identical and hashed without invented coordinates', t => {
  const { checkout, runtime, put, output, generate, manifest } = builtCheckout(t)
  const nested = 'node_modules/helper/sub/package.json'
  const bytes = '{"name":"helper/sub","main":"../index.js"}\n'
  put(nested, bytes)
  put('node_modules/helper/web/package.json', '{"name":"helper/web","module":"../index.js"}')
  manifest('node_modules/portable', 'portable', { main: false })
  manifest('node_modules/helper', 'helper', { main: '' })
  generate()
  const { packages, files } = JSON.parse(readFileSync(join(runtime, closure)))
  assert.equal(packages[nested], undefined)
  assert.equal(files[nested], sha(bytes))
  assert.equal(readFileSync(join(checkout, nested), 'utf8'), bytes)
  assert.equal(readFileSync(join(runtime, nested), 'utf8'), bytes)
  rmSync(output, { recursive: true })
  put(nested, '{"name":"helper/sub","main":"../../engine/index.js"}')
  assert.throws(generate, /Escaping nested package entry/u)
  put('node_modules/helper/package.json', '{"name":"helper","main":"index.js"}')
  assert.throws(generate, /Invalid package coordinates/u)
})

test('checkout hardlinks become independent regular files while source symlinks fail', t => {
  const { checkout, output, runtime, generate, engine } = builtCheckout(t)
  const alias = join(checkout, helpers[1])
  rmSync(alias)
  symlinkSync(engine, alias, 'file')
  assert.throws(generate, /Unsafe source file/u)
  assert.equal(existsSync(output), false)
  rmSync(alias)
  linkSync(engine, alias)
  assert.equal(lstatSync(engine).nlink, 2)
  const original = readFileSync(engine)
  generate()
  writeFileSync(engine, '{}')
  for (const name of [helpers[1], 'node_modules/engine/package.json']) {
    const file = join(runtime, name)
    const stat = lstatSync(file)
    assert.ok(stat.isFile())
    assert.equal(stat.nlink, 1)
    assert.deepEqual(readFileSync(file), original)
  }
})

test('materialization rejects missing helpers, external packages and escaping globs', t => {
  const { root, checkout, output, generate, manifest, put, link, engine } = builtCheckout(t)
  const original = readFileSync(engine)
  const file = join(checkout, helpers[1])
  rmSync(file)
  assert.throws(generate, /capability-spec.json/u)
  put(helpers[1], '{}')
  rmSync(link)
  symlinkSync(join(root, 'source/runtime'), link, 'junction')
  assert.throws(generate, /Unsafe dependency/u)
  manifest('apps/cli', 'cli', { files: ['../../package.json'] })
  assert.throws(generate, /Unsafe package files/u)
  assert.deepEqual(readFileSync(engine), original)
  assert.equal(existsSync(output), false)
})

test('developer archives and runner require selection and checkout staging still uses the dev-test descriptor', t => {
  const { root, checkout, archives, generate, runtime, output } = builtCheckout(t, true)
  const trial = 'scripts/gis-authoring/runner.bundle.mjs'
  const pack = 'balanced/gis-pack-geoai-dev.dspack'
  generate()
  assert.ok(!existsSync(join(output, pack)) && !existsSync(join(runtime, trial)))
  rmSync(output, { recursive: true })
  generate('--include-dev')
  assert.ok(existsSync(join(output, pack)) && existsSync(join(runtime, trial)))
  assert.throws(generate, /EEXIST/u)
  assert.ok(existsSync(join(runtime, closure)))
  const dev = join(root, 'dev')
  const plain = fixture(t)
  run(builder, plain.checkout, archives, dev)
  assert.deepEqual(JSON.parse(readFileSync(join(dev, 'runtime', closure))), { format: 'gis-checkout.v1' })
  assert.ok(existsSync(join(checkout, trial)))
})
