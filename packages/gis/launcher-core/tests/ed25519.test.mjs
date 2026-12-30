/** Exercise the independent Ed25519 publisher and public fixture builds through their real entry points. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync,
  symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, sep } from 'node:path'
import { test } from 'node:test'
import { launcher, testLauncher } from '../src/index.ts'
import { compose, packOptions } from '../src/packs.ts'
import { installRelease, verifyRelease } from '../src/release.ts'
import { addAuthoringFixture, fixture, run, signer } from './release-fixture.mjs'

const manifest = 'gis-release-manifest.v2.json'
const id = 'gis-pack-vector-data'
const sha = data => createHash('sha256').update(data).digest('hex')
const runner = 'packages/gis/sandbox-runner'
const closure = 'gis-runtime-closure.json'
const buildPython = () => realpathSync(process.env.GIS_BUILD_PYTHON ?? (process.platform === 'win32'
  ? join(process.env.pythonLocation, 'python.exe') : '/usr/bin/python3'))

function writeArchives(archives, ...ids) {
  execFileSync(buildPython(), ['-I', '-B', '-S', '-c', `
import sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from probe import digest, document, write_archive
directory = Path(sys.argv[2])
index = {}
for pack_id in sys.argv[3:]:
    archive = directory / (pack_id + '.dspack')
    manifest = dict(formatVersion=3, manifestVersion=5, type='gis-composition', id=pack_id, version='1.0.0',
                    composition={}, packages=[], profiles=[], skills=[], payload={})
    write_archive(archive, {'manifest.json': document(manifest)})
    index[pack_id] = digest(archive.read_bytes())
(directory / 'sha256.json').write_bytes(document(index))
`, dirname(signer), archives, ...ids], { timeout: 10_000 })
}

function writeClosure(runtime) {
  for (const name of ['scripts/gis-doctor/matrix.mjs', 'scripts/gis-doctor/capability-spec.json',
    runner + '/hardware/index.mjs',
    ...['files', 'extension', 'gpu_device', 'runner', 'scratch', 'thread_env'].map(name => `${runner}/host/${name}.py`)]) {
    mkdirSync(dirname(join(runtime, name)), { recursive: true })
    cpSync(new URL('../../../../' + name, import.meta.url), join(runtime, name))
  }
  const packages = {}
  const files = {}
  for (const path of readdirSync(runtime, { recursive: true }).sort()) {
    const name = path.split(sep).join('/')
    const file = join(runtime, path)
    if (!lstatSync(file).isFile() || name === closure) continue
    if (name === 'package.json' || name.endsWith('/package.json')) {
      const metadata = JSON.parse(readFileSync(file))
      metadata.name ??= 'gis-fixture-' + Object.keys(packages).length
      metadata.version ??= '1.0.0'
      packages[name] = { name: metadata.name, version: metadata.version }
      writeFileSync(file, JSON.stringify(metadata))
    }
    files[name] = sha(readFileSync(file))
  }
  writeFileSync(join(runtime, closure), JSON.stringify({
    format: 'gis-runtime-closure.v1', platform: process.platform, arch: process.arch,
    nodeVersion: process.versions.node, nodeAbi: process.versions.modules, packages, files,
  }))
}

function stageMaterialized(tool, runtime, archives, output, ...flags) {
  run(tool, 'stage', runtime, archives, output, '--materialized', '--build-python', buildPython(), ...flags)
}

test('a signed installed GIS package loads split runtime chunks with plain Node', t => {
  const { root, checkout, store } = fixture(t)
  const source = join(root, 'split-release')
  const pkg = join(checkout, 'packages/gis/plugin-catalog')
  const pack = join(checkout, 'packages/gis/bundle-manifest/packs/split.pack.json')
  writeFileSync(pack, JSON.stringify({ id, plugins: ['gis-plugin-catalog'] }))
  mkdirSync(join(pkg, 'lib'), { recursive: true })
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-gis-plugin-catalog', type: 'module', files: ['lib/contracts.js', '!lib/private.js'],
  }))
  writeFileSync(join(pkg, 'lib/contracts.js'), 'export { catalog } from "./catalog.generated-fixture1.js"\n')
  writeFileSync(join(pkg, 'lib/catalog.generated-fixture1.js'), 'export const catalog = "split runtime"\n')
  writeFileSync(join(pkg, 'lib/private.js'), 'throw new Error("excluded")\n')
  run(signer, 'stage', checkout, join(root, 'archives'), source)
  run(signer, 'test-sign', source)
  const installed = run(signer, 'test-install', source, store)
  const lib = join(installed, 'runtime', 'packages/gis/plugin-catalog/lib')
  assert.equal(run('--no-global-search-paths', '--input-type=module', '-e',
    'console.log((await import(process.argv[1])).catalog)', join(lib, 'contracts.js')), 'split runtime')
  assert.equal(existsSync(join(lib, 'private.js')), false)
})

function policy(root, directory, extra = {}) {
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'policy.json'), JSON.stringify({ directory, rates: { flash: { context: 1, input: 1, output: 1 } }, ...extra }))
  return home
}

test('a fresh publisher is trusted by the launcher and both staged extension verifiers', async t => {
  const { root, source, store, checkout } = fixture(t)
  const trusted = join(root, 'trusted')
  const key = join(root, 'publisher.key')
  run(signer, 'release-build', trusted, key)
  const tool = join(trusted, 'scripts/gis-pack/sign.mjs')
  assert.throws(() => run(tool, 'sign', source, key), /HASH_INVALID/)
  rmSync(source, { recursive: true })
  const target = join(checkout, runner)
  mkdirSync(join(target, 'lib'), { recursive: true })
  writeFileSync(join(target, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-gis-sandbox-runner',
    type: 'module', dependencies: { zod: '*' } }))
  cpSync(new URL('../../sandbox-runner/src/extension-integrity.ts', import.meta.url), join(target, 'lib/extension-integrity.ts'))
  cpSync(new URL('../../sandbox-runner/node_modules/zod/', import.meta.url), join(checkout, 'node_modules/zod'),
    { recursive: true, dereference: true })
  const archives = join(root, 'archives')
  writeArchives(archives, id)
  writeClosure(checkout)
  stageMaterialized(tool, checkout, archives, source)
  run(tool, 'sign', source, key, '--build-python', buildPython())
  const data = readFileSync(join(source, manifest))
  const payload = JSON.parse(data)
  assert.equal(payload.format, 'gis-release-manifest.v2')
  assert.equal(payload.trustDomain, 'release')
  assert.equal(payload.keyId, sha(createPublicKey(readFileSync(key)).export({ type: 'spki', format: 'der' })))
  assert.equal(run(tool, 'verify', source), sha(data))
  assert.throws(() => run(tool, 'test-verify', source), /SIGNATURE_INVALID/)
  const directory = run(tool, 'install', source, store)
  const cli = join(trusted, 'packages/gis/launcher-core/src/cli.ts')
  assert.equal(JSON.parse(run(cli, policy(root, directory), 'list')).packOptions[0].id, id)
  const installed = join(directory, 'runtime', runner)
  const verifier = await import(join(installed, 'lib/extension-integrity.ts'))
  assert.equal(verifier.extensionKeyDomain(payload.keyId), 'release')
  assert.throws(() => verifier.assertExtensionKeyDomain(payload.keyId, 'local-authoring'), { code: 'KEY_INVALID' })
  const publicKeyPem = createPublicKey(readFileSync(key)).export({ type: 'spki', format: 'pem' })
  const digest = sha(data)
  const signature = readFileSync(join(source, manifest + '.sig')).toString('hex')
  execFileSync('python3', ['-I', '-B', '-c', `
import json, sys
sys.path.insert(0, sys.argv[1])
from extension import authenticate
raw, spec, signature = json.load(sys.stdin)
authenticate(raw.encode(), signature, spec)
`, join(installed, 'host')], { input: JSON.stringify([data.toString(), {
    publicKeyPem, manifest_sha256: digest, trust: { trustDomain: 'release', keyFingerprint: payload.keyId },
  }, { algorithm: 'Ed25519', manifest_sha256: digest, key_fingerprint: payload.keyId, signature }]) })
  const file = join(trusted, runner, 'hardware/release-spki.txt')
  chmodSync(file, 0o600)
  writeFileSync(file, 'MCowBQYDK2VwAyEAj//dWlRcPzxt2z5xEUS4ZtO+8SxqL9PXHfjKUuWtjJ8=')
  assert.throws(() => run(tool, 'verify', source), /SIGNATURE_INVALID/)
})

test('only explicit test entries accept the fixture and reuse a read-only version independent of checkout', t => {
  const { root, source, store, checkout } = fixture(t)
  run(signer, 'test-sign', source)
  const digest = run(signer, 'test-verify', source)
  assert.throws(() => verifyRelease(source), /SIGNATURE_INVALID/)
  assert.throws(() => installRelease(source, store), /SIGNATURE_INVALID/)
  assert.throws(() => verifyRelease(source, 'local-authoring'), /SIGNATURE_INVALID/)
  const directory = installRelease(source, store, 'dev-test')
  const before = statSync(directory)
  if (process.platform !== 'win32') assert.equal(before.mode & 0o222, 0)
  assert.equal(installRelease(source, store, 'dev-test'), directory)
  assert.equal(statSync(directory).ino, before.ino)
  rmSync(checkout, { recursive: true })
  rmSync(source, { recursive: true })
  assert.throws(() => packOptions({ directory }), /SIGNATURE_INVALID/)
  assert.throws(() => compose({ directory }, [id], false), /SIGNATURE_INVALID/)
  assert.equal(compose({ directory }, [id], false, 'dev-test').digest, digest)
  const trusted = join(root, 'trusted')
  run(signer, 'test-build', trusted)
  const cli = join(trusted, 'packages/gis/launcher-core/src/cli.ts')
  assert.equal(JSON.parse(run(cli, policy(root, directory), 'list')).packOptions[0].id, id)
  mkdirSync(join(store, 'node_modules'))
  assert.throws(() => packOptions({ directory }, 'dev-test'), /UNSAFE_RELEASE/)
})

test('default staging omits the developer archive and rejects a developer runtime without opt-in', t => {
  const { root, checkout } = fixture(t)
  const archives = join(root, 'archives')
  const dev = 'gis-pack-geoai-dev'
  const plugin = 'gis-agent-plugin-creation'
  const name = '@deepseek-ai/dsh-' + plugin
  const author = join(checkout, 'packages/gis/agent-plugin-creation')
  mkdirSync(join(author, 'lib'), { recursive: true })
  writeFileSync(join(author, 'package.json'), JSON.stringify({ name }))
  writeFileSync(join(author, 'lib/index.js'), 'throw Error()')
  writeFileSync(join(checkout, 'packages/gis/launcher-core/package.json'), JSON.stringify({
    peerDependencies: { [name]: '*' }, peerDependenciesMeta: { [name]: { optional: true } },
  }))
  writeFileSync(join(checkout, 'packages/gis/bundle-manifest/packs', dev + '.pack.json'),
    JSON.stringify({ id: dev, plugins: [plugin] }))
  addAuthoringFixture(checkout)
  writeArchives(archives, id, dev)
  writeClosure(checkout)
  const base = join(root, 'base')
  assert.throws(() => stageMaterialized(signer, checkout, archives, base), /Developer closure must match/)
  const stagedDev = join(root, 'developer')
  stageMaterialized(signer, checkout, archives, stagedDev, '--include-dev')
  for (const path of ['packages/gis/agent-plugin-creation', 'packages/bundle/gis-dev-authoring', 'scripts/gis-authoring']) {
    rmSync(join(checkout, path), { recursive: true })
  }
  writeClosure(checkout)
  stageMaterialized(signer, checkout, archives, base)
  for (const [stage, selected] of [[base, false], [stagedDev, true]]) {
    run(signer, 'test-sign', stage, '--build-python', buildPython())
    const { files } = JSON.parse(readFileSync(join(stage, manifest)))
    assert.equal(Object.keys(files).some(path => path.includes('agent-plugin-creation')), selected)
    assert.equal(Object.hasOwn(files, 'balanced/' + dev + '.dspack'), selected)
    assert.equal(Object.hasOwn(files, 'runtime/scripts/gis-authoring/runner.bundle.mjs'), selected)
    assert.equal(Object.hasOwn(files, 'runtime/packages/bundle/gis-dev-authoring/cordis.patch.yml'), selected)
  }
})

test('checkout staging shares workspace modules between the CLI and Host plugins', t => {
  const { root, checkout } = fixture(t)
  const boot = '@deepseek-ai/dsh-app-boot'
  const editor = '@deepseek-ai/dsh-config-editor'
  for (const dir of ['node_modules', 'apps/cli/node_modules']) {
    const path = join(checkout, dir, boot)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'package.json'), JSON.stringify({ name: boot, main: 'index.js' }))
    writeFileSync(join(path, 'index.js'), 'module.exports = new WeakMap()')
  }
  const plugin = join(checkout, 'node_modules', editor)
  mkdirSync(plugin)
  writeFileSync(join(plugin, 'package.json'), JSON.stringify({ name: editor, dependencies: { [boot]: 'workspace:*' } }))
  writeFileSync(join(checkout, 'apps/cli/package.json'), JSON.stringify({
    dependencies: { [boot]: 'workspace:*', [editor]: 'workspace:*' },
  }))
  const stage = join(root, 'shared')
  run(signer, 'stage', checkout, join(root, 'archives'), stage)
  const runtime = join(stage, 'runtime')
  const cli = createRequire(join(runtime, 'apps/cli/lib/bin.js'))
  const host = createRequire(join(runtime, 'node_modules', editor, 'package.json'))
  assert.equal(cli(boot), host(boot))
})

test('a materialized loader resolves its optional binding and nested peer after relocation', t => {
  const { root, checkout, source, store } = fixture(t)
  const modules = join(checkout, 'node_modules')
  function pkg(dir, name, version, deps, code) {
    const path = join(dir, name)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'package.json'), JSON.stringify({ name, version, ...deps }))
    writeFileSync(join(path, 'index.js'), code)
  }
  pkg(modules, 'loader', '1.0.0', { peerDependencies: { codec: '2.0.0' }, optionalDependencies: { binding: '1.0.0' } },
    "module.exports = [require('binding'), require('codec')]")
  pkg(modules, 'binding', '1.0.0', {}, 'module.exports = 1')
  pkg(join(modules, 'loader/node_modules'), 'codec', '2.0.0', {}, 'module.exports = 2')
  pkg(modules, 'codec', '1.0.0', {}, 'module.exports = 0')
  pkg(modules, 'engine', '1.0.0', { dependencies: { loader: '1.0.0' } }, "module.exports = require('loader')")
  rmSync(source, { recursive: true })
  const archives = join(root, 'archives')
  writeArchives(archives, id)
  writeClosure(checkout)
  stageMaterialized(signer, checkout, archives, source)
  run(signer, 'test-sign', source, '--build-python', buildPython())
  const directory = installRelease(source, store, 'dev-test')
  rmSync(checkout, { recursive: true })
  rmSync(source, { recursive: true })
  const { files } = JSON.parse(readFileSync(join(directory, manifest)))
  assert.equal(files['runtime/node_modules/binding/index.js'], sha('module.exports = 1'))
  assert.equal(files['runtime/node_modules/loader/node_modules/codec/index.js'], sha('module.exports = 2'))
  assert.ok(Object.values(files).every(value => !value.startsWith('link:')))
  assert.deepEqual(createRequire(join(directory, 'runtime/apps/cli/lib/bin.js'))('engine'), [1, 2])
})

test('renamed test keys and local authoring signatures cannot impersonate a publisher or supply a bundled root', t => {
  const { root, source } = fixture(t)
  run(signer, 'test-sign', source)
  const file = join(source, manifest)
  const data = readFileSync(file)
  const renamed = join(root, 'production.pem')
  const seed = createHash('sha256').update('gis-release-manifest.v2 public dev-test fixture').digest()
  const dev = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der', type: 'pkcs8' })
  const local = generateKeyPairSync('ed25519').privateKey
  for (const key of [dev, local]) {
    writeFileSync(renamed, key.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
    assert.throws(() => run(signer, 'sign', source, renamed), /SIGNATURE_INVALID/)
    writeFileSync(renamed, createPublicKey(key).export({ type: 'spki', format: 'pem' }))
    assert.throws(() => run(signer, 'verify', source, renamed), /Trust roots/)
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(data), trustDomain: 'release' }) + '\n')
    writeFileSync(file, forged)
    writeFileSync(file + '.sig', sign(null, forged, key))
    assert.throws(() => verifyRelease(source), /SIGNATURE_INVALID/)
    assert.throws(() => verifyRelease(source, 'dev-test'), /HASH_INVALID|SIGNATURE_INVALID/)
  }
  writeFileSync(file, data)
  writeFileSync(file + '.sig', sign(null, data, local))
  assert.throws(() => verifyRelease(source, 'dev-test'), /SIGNATURE_INVALID/)
  writeFileSync(file + '.sig', sign(null, data, dev))
  writeFileSync(join(source, 'balanced/production.pub'), readFileSync(renamed))
  assert.throws(() => verifyRelease(source, 'dev-test'), /UNSAFE_RELEASE/)
  assert.throws(() => compose({ directory: source, publicKey: renamed }, [id], false), /CHECK_RELEASE_PATHS/)
})

test('all staged files, including transitive modules, archives, compiler inputs and both lib trees, are authenticated', t => {
  const { root, checkout, source, store } = fixture(t)
  const archives = join(root, 'archives')
  rmSync(source, { recursive: true })
  writeArchives(archives, id)
  writeClosure(checkout)
  stageMaterialized(signer, checkout, archives, source)
  run(signer, 'test-sign', source, '--build-python', buildPython())
  const data = readFileSync(join(source, manifest))
  const { files } = JSON.parse(data)
  for (const name of ['runtime/node_modules/helper/index.js', 'runtime/lib/recipes/example.json',
    'runtime/packages/gis/launcher-core/lib/bridge.js', 'runtime/packages/core/agent-loop/lib/index.js',
    'runtime/apps/cli/lib/bin.js', 'runtime/scripts/gis-pack/business.py', 'runtime/packages/gis/bundle-manifest/compile.mjs',
    'balanced/sha256.json', 'balanced/' + id + '.dspack']) assert.ok(Object.hasOwn(files, name), name)
  assert.ok(Object.hasOwn(files, 'runtime/' + closure))
  assert.ok(Object.values(files).every(value => !value.startsWith('link:')))
  for (const name of Object.keys(files)) {
    const path = join(source, name)
    const original = readFileSync(path)
    writeFileSync(path, Buffer.concat([original, Buffer.from(' ')]))
    assert.throws(() => verifyRelease(source, 'dev-test'), /HASH_INVALID/, name)
    writeFileSync(path, original)
  }
  writeFileSync(join(source, 'runtime/injected.js'), '')
  assert.throws(() => installRelease(source, store, 'dev-test'), /HASH_INVALID/)
  assert.deepEqual(readdirSync(store), [])
  symlinkSync(store, join(source, 'runtime/node_modules/escape'), 'dir')
  assert.throws(() => verifyRelease(source, 'dev-test'), /UNSAFE_RELEASE/)
})

test('bad signatures and frozen byte drift block install, list, verify and start before Python or JS runs', async t => {
  const { root, source, store, marker } = fixture(t)
  run(signer, 'test-sign', source)
  const directory = installRelease(source, store, 'dev-test')
  const home = policy(root, directory)
  const app = await testLauncher(home, false, {
    credential: async () => 'fixture',
    transport: async () => assert.fail('No requests before signature verification'),
  })
  try {
    await app.dispatch({ action: 'create', id: 'map', packs: [id], mode: 'oci' })
    assert.equal((await app.dispatch({ action: 'list' })).packOptions[0].id, id)
    for (const base of [directory, source]) {
      for (const [name, text] of [
        ['scripts/gis-pack/business.py', 'open(' + JSON.stringify(marker) + ', "w").close()'],
        ['packages/gis/bundle-manifest/compile.mjs', 'import {writeFileSync} from "node:fs";writeFileSync(' + JSON.stringify(marker) + ',"")'],
      ]) {
        const path = join(base, 'runtime', name)
        chmodSync(path, 0o600)
        writeFileSync(path, text)
        chmodSync(path, 0o400)
      }
    }
    writeFileSync(join(source, manifest + '.sig'), Buffer.alloc(64))
    assert.throws(() => installRelease(source, store, 'dev-test'), /SIGNATURE_INVALID/)
    for (const action of ['list', 'verify', 'start']) {
      await assert.rejects(app.dispatch({ action, id: 'map' }), /HASH_INVALID/)
    }
    assert.equal(existsSync(marker), false)
  } finally { await app.close() }
  const normal = await launcher(policy(root, directory, { trustDomain: 'dev-test' }))
  try {
    await assert.rejects(normal.dispatch({ action: 'list' }), /CHECK_RELEASE_PATHS/)
    await assert.rejects(normal.probe('flash'), /CHECK_RELEASE_PATHS/)
  } finally { await normal.close() }
})
