/** Exercise the independent Ed25519 publisher and public fixture builds through their real entry points. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { test } from 'node:test'
import { launcher, testLauncher } from '../src/index.ts'
import { compose, packOptions } from '../src/packs.ts'
import { installRelease, verifyRelease } from '../src/release.ts'
import { addAuthoringFixture, fixture, run, signer } from './release-fixture.mjs'

const manifest = 'gis-release-manifest.v2.json'
const id = 'gis-pack-vector-data'
const sha = data => createHash('sha256').update(data).digest('hex')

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
  const runner = 'packages/gis/sandbox-runner'
  const target = join(checkout, runner)
  mkdirSync(join(target, 'lib'), { recursive: true })
  writeFileSync(join(target, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-gis-sandbox-runner',
    type: 'module', files: ['host/*.py'], dependencies: { zod: '*' } }))
  writeFileSync(join(checkout, 'packages/gis/launcher-core/package.json'),
    JSON.stringify({ dependencies: { '@deepseek-ai/dsh-gis-sandbox-runner': '*' } }))
  mkdirSync(join(checkout, 'node_modules/@deepseek-ai'))
  symlinkSync('../../' + runner, join(checkout, 'node_modules/@deepseek-ai/dsh-gis-sandbox-runner'), 'dir')
  cpSync(new URL('../../sandbox-runner/src/extension-integrity.ts', import.meta.url), join(target, 'lib/extension-integrity.ts'))
  for (const file of ['files.py', 'extension.py'])
    cpSync(new URL('../../sandbox-runner/host/' + file, import.meta.url), join(target, 'host', file))
  cpSync(new URL('../../sandbox-runner/node_modules/zod/', import.meta.url), join(checkout, 'node_modules/zod'),
    { recursive: true, dereference: true })
  run(tool, 'stage', checkout, join(root, 'archives'), source)
  run(tool, 'sign', source, key)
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

test('default staging excludes the developer archive and optional authoring peer even when installed', t => {
  const { root, checkout, source } = fixture(t)
  const archives = join(root, 'archives')
  const dev = 'gis-pack-geoai-dev'
  const plugin = 'gis-agent-plugin-creation'
  const name = '@deepseek-ai/dsh-' + plugin
  const author = join(checkout, 'packages/gis/agent-plugin-creation')
  mkdirSync(join(author, 'lib'), { recursive: true })
  writeFileSync(join(author, 'package.json'), JSON.stringify({ name }))
  writeFileSync(join(author, 'lib/index.js'), 'throw Error()')
  mkdirSync(join(checkout, 'node_modules/@deepseek-ai'))
  symlinkSync('../../packages/gis/agent-plugin-creation', join(checkout, 'node_modules', name), 'dir')
  writeFileSync(join(checkout, 'packages/gis/launcher-core/package.json'), JSON.stringify({
    peerDependencies: { [name]: '*' }, peerDependenciesMeta: { [name]: { optional: true } },
  }))
  writeFileSync(join(checkout, 'packages/gis/bundle-manifest/packs', dev + '.pack.json'),
    JSON.stringify({ id: dev, plugins: [plugin] }))
  writeFileSync(join(archives, dev + '.dspack'), 'developer')
  writeFileSync(join(archives, 'sha256.json'), JSON.stringify({ [id]: sha('archive'), [dev]: sha('developer') }))
  addAuthoringFixture(checkout)
  for (const selected of [false, true]) {
    rmSync(source, { recursive: true })
    run(signer, 'stage', checkout, archives, source, ...selected ? ['--include-dev'] : [])
    run(signer, 'test-sign', source)
    const { files } = JSON.parse(readFileSync(join(source, manifest)))
    assert.equal(Object.keys(files).some(path => path.includes('agent-plugin-creation')), selected)
    assert.equal(Object.hasOwn(files, 'balanced/' + dev + '.dspack'), selected)
    assert.equal(Object.hasOwn(files, 'runtime/scripts/gis-authoring/runner.bundle.mjs'), selected)
    assert.equal(Object.hasOwn(files, 'runtime/packages/bundle/gis-dev-authoring/cordis.patch.yml'), selected)
  }
})

test('a shared pnpm loader resolves the caller’s optional binding and its own peer after relocation', t => {
  const { root, checkout, source, store } = fixture(t)
  const modules = join(checkout, 'node_modules')
  const pnpm = join(modules, '.pnpm')
  function pkg(name, version, deps, code) {
    const path = join(pnpm, name + '@' + version, 'node_modules', name)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'package.json'), JSON.stringify({ name, version, ...deps }))
    writeFileSync(join(path, 'index.js'), code)
    return path
  }
  function link(path, target) {
    mkdirSync(dirname(path), { recursive: true })
    symlinkSync(relative(dirname(path), target), path, 'dir')
  }
  const loader = pkg('loader', '1', { peerDependencies: { codec: '2' } },
    "module.exports = [require('binding'), require('codec')]")
  const binding = pkg('binding', '1', {}, 'module.exports = 1')
  link(join(dirname(loader), 'codec'), pkg('codec', '2', {}, 'module.exports = 2'))
  link(join(pnpm, 'node_modules/codec'), pkg('codec', '1', {}, 'module.exports = 0'))
  link(join(pnpm, 'node_modules/binding'), binding)
  const engine = join(modules, 'engine')
  writeFileSync(join(engine, 'package.json'), JSON.stringify({ dependencies: { loader: '1' }, optionalDependencies: { binding: '1' } }))
  writeFileSync(join(engine, 'index.js'), "module.exports = require('loader')")
  link(join(engine, 'node_modules/loader'), loader)
  link(join(engine, 'node_modules/binding'), binding)
  rmSync(source, { recursive: true })
  run(signer, 'stage', checkout, join(root, 'archives'), source)
  run(signer, 'test-sign', source)
  const directory = installRelease(source, store, 'dev-test')
  rmSync(checkout, { recursive: true })
  rmSync(source, { recursive: true })
  const { files } = JSON.parse(readFileSync(join(directory, manifest)))
  assert.match(files['runtime/node_modules/.pnpm/node_modules/binding'], /^link:/u)
  assert.equal(Object.hasOwn(files, 'runtime/node_modules/.pnpm/node_modules/codec'), false)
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
  const { source, store } = fixture(t)
  run(signer, 'test-sign', source)
  const data = readFileSync(join(source, manifest))
  const { files } = JSON.parse(data)
  for (const name of ['runtime/node_modules/helper/index.js', 'runtime/lib/recipes/example.json',
    'runtime/packages/gis/launcher-core/lib/bridge.js', 'runtime/packages/core/agent-loop/lib/index.js',
    'runtime/apps/cli/lib/bin.js', 'runtime/scripts/gis-pack/business.py', 'runtime/packages/gis/bundle-manifest/compile.mjs',
    'balanced/sha256.json', 'balanced/' + id + '.dspack']) assert.ok(Object.hasOwn(files, name), name)
  for (const [name, value] of Object.entries(files)) {
    if (value.startsWith('link:')) continue
    const path = join(source, name)
    const original = readFileSync(path)
    writeFileSync(path, Buffer.concat([original, Buffer.from(' ')]))
    assert.throws(() => verifyRelease(source, 'dev-test'), /HASH_INVALID/, name)
    writeFileSync(path, original)
  }
  const link = join(source, 'runtime/node_modules/engine/node_modules/helper')
  rmSync(link)
  symlinkSync('../../js-yaml', link, 'dir')
  assert.throws(() => verifyRelease(source, 'dev-test'), /HASH_INVALID/)
  rmSync(link)
  symlinkSync('../../helper', link, 'dir')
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
