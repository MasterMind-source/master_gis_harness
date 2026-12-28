/** Exercise the independent signer against inert target bytes and an explicitly selected build Python. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { fixture, run, signer } from '../../packages/gis/launcher-core/tests/release-fixture.mjs'

const pack = 'gis-pack-vector-data'
const pkg = '@deepseek-ai/dsh-gis-vector-fixture'
const manifest = 'gis-release-manifest.v2.json'

const buildPython = realpathSync(process.env.GIS_BUILD_PYTHON ?? (process.platform === 'win32'
  ? join(process.env.pythonLocation, 'python.exe') : '/usr/bin/python3'))
const selection = ['--build-python', buildPython]
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const closure = 'gis-runtime-closure.json'

function archiveFixture(t) {
  const { root, source, marker } = fixture(t)
  const trusted = join(root, 'trusted')
  run(signer, 'test-build', trusted)
  const tool = join(trusted, 'scripts/gis-pack/sign.mjs')
  const runtime = join(source, 'runtime')
  for (const [i, path] of ['core/agent-loop', 'gis/launcher-core', 'gis/bundle-manifest', 'bundle/gis-core'].entries()) {
    writeFileSync(join(runtime, 'packages', path, 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/fixture-' + i, version: '1.0.0' }))
  }
  const target = join(runtime, 'packages/gis/vector-fixture')
  mkdirSync(join(target, 'lib'), { recursive: true })
  const module = join(target, 'lib/index.js')
  const js = `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'executed JS')\n`
  const python = `from pathlib import Path\nPath(${JSON.stringify(marker)}).write_text('executed Python')\n`
  writeFileSync(join(runtime, 'packages/gis/bundle-manifest/compile.mjs'), js)
  for (const file of ['business.py', 'probe.py']) writeFileSync(join(runtime, 'scripts/gis-pack', file), python)
  writeFileSync(join(target, 'lib/worker.py'), python)
  writeFileSync(join(target, 'package.json'), JSON.stringify({ name: pkg, version: '1.0.0', main: './lib/index.js' }))
  writeFileSync(module, js)
  execFileSync(buildPython, ['-I', '-B', '-S', '-c', `
import hashlib, io, json, sys, tarfile
from pathlib import Path
stage, package = map(Path, sys.argv[1:3])
pack_id, name = sys.argv[3:5]

def encode(data):
    return (json.dumps(data, separators=(',', ':'), sort_keys=True) + '\\n').encode()

def digest(data):
    return hashlib.sha256(data).hexdigest()

def add(archive, path, data):
    entry = tarfile.TarInfo(path)
    entry.size = len(data)
    archive.addfile(entry, io.BytesIO(data))

buffer = io.BytesIO()
with tarfile.open(fileobj=buffer, mode='w:gz') as archive:
    for path in ('package.json', 'lib/index.js', 'lib/worker.py'):
        add(archive, 'package/' + path, (package / path).read_bytes())
payload = buffer.getvalue()
path = 'packages/dsh-gis-vector-fixture-1.0.0.tgz'
pack = dict(formatVersion=3, manifestVersion=5, type='gis-composition', id=pack_id, version='1.0.0',
            composition={}, packages=[dict(name=name, version='1.0.0', tarball=path, sha256=digest(payload))],
            profiles=[], skills=[], payload={path: digest(payload)})
archive_path = stage / 'balanced' / (pack_id + '.dspack')
with tarfile.open(archive_path, mode='w:') as archive:
    add(archive, 'manifest.json', encode(pack))
    add(archive, path, payload)
(stage / 'balanced/sha256.json').write_bytes(encode({pack_id: digest(archive_path.read_bytes())}))
`, source, target, pack, pkg], { stdio: 'pipe', timeout: 10_000, env: { SystemRoot: process.env.SystemRoot } })
  return { root, source, runtime, marker, trusted, tool, module, js }
}

test('opt-in signing compares runtime bytes without executing staged JS or Python', t => {
  const { source, marker, tool, module, js } = archiveFixture(t)
  for (const args of [[], ['--build-python', 'python3']]) {
    assert.throws(() => run(tool, 'test-sign', source, '--check-runtime', ...args), /Supply --build-python/u)
  }

  if (process.platform !== 'win32') {
    assert.throws(() => run(tool, 'test-sign', source, '--check-runtime', '--build-python', realpathSync('/usr/bin/true')),
      /Build Python did not complete the check/u)
  }
  writeFileSync(module, 'export {}\n')
  assert.throws(() => run(tool, 'test-sign', source, '--check-runtime', ...selection), error => {
    assert.match(error.stderr, /Installed package mismatch for @deepseek-ai\/dsh-gis-vector-fixture package\/lib\/index\.js/u)
    return true
  })
  assert.equal(existsSync(join(source, manifest)), false)
  assert.equal(existsSync(join(source, manifest + '.sig')), false)
  assert.equal(existsSync(marker), false)

  writeFileSync(module, js)
  run(tool, 'test-sign', source, '--check-runtime', ...selection)
  assert.equal(existsSync(join(source, manifest + '.sig')), true)
  assert.equal(existsSync(marker), false)
  assert.match(run(tool, 'test-verify', source), /^[a-f0-9]{64}$/u)
})

const runner = 'packages/gis/sandbox-runner'
const runnerName = '@deepseek-ai/dsh-gis-sandbox-runner'
const hoisted = 'node_modules/' + runnerName
const pin = 'hardware/release-spki.txt'
const system = '@deepseek-ai/node-addon-system'
const native = system + '-' + process.platform + '-' + process.arch
const legacy = 'node_modules/@google/genai/node/package.json'

function materialized(t, consumers = false) {
  const { root, source, runtime: checkout, marker, trusted } = archiveFixture(t)
  const key = join(root, 'publisher.key')
  const publisher = join(root, 'publisher')
  run(signer, 'release-build', publisher, key)
  const tool = join(publisher, 'scripts/gis-pack/sign.mjs')
  function put(name, bytes, mode) {
    const path = join(checkout, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes, { mode })
  }
  function dependency(name, fields = {}) {
    put('node_modules/' + name + '/package.json', JSON.stringify({ name, version: '1.0.0', ...fields }))
  }
  for (const path of Object.keys(JSON.parse(readFileSync(join(trusted, 'launcher.json'))).files)) {
    if (path.startsWith('scripts/gis-doctor/') || path.startsWith(runner + '/')) put(path, readFileSync(join(trusted, path)))
  }
  put('package.json', '{"name":"fixture","type":"module","version":"1.0.0"}')
  put('apps/cli/package.json', '{"name":"cli","version":"1.0.0","dependencies":{"engine":"1"}}')
  put('packages/bundle/gis-core/package.json', '{"name":"core","version":"1.0.0","files":["cordis.patch.yml"]}')
  put('packages/gis/bundle-manifest/packs/vector.pack.json', JSON.stringify({
    id: pack, supportPackages: ['gis-vector-fixture', 'gis-sandbox-runner'],
  }))
  put(runner + '/package.json', JSON.stringify({ name: runnerName, version: '1.0.0', type: 'module',
    files: ['hardware/*', 'host/*.py', 'lib/extension-integrity.js'], dependencies: consumers ? { zod: '*' } : {} }))
  mkdirSync(dirname(join(checkout, hoisted)), { recursive: true })
  symlinkSync(join(checkout, runner), join(checkout, hoisted), 'junction')
  if (consumers) {
    const verifier = new URL('../../packages/gis/sandbox-runner/src/extension-integrity.ts', import.meta.url)
    put(runner + '/lib/extension-integrity.js', stripTypeScriptTypes(readFileSync(verifier, 'utf8')))
    cpSync(realpathSync(new URL('../../node_modules/zod', import.meta.url)), join(checkout, 'node_modules/zod'), { recursive: true })
  }
  dependency('helper', { main: 'index.js' })
  dependency('js-yaml')
  dependency(system, { optionalDependencies: { [native]: '1' } })
  for (const file of ['index', 'flock']) put('node_modules/' + system + '/lib/' + file + '.js', 'export {}')
  dependency(native, { os: [process.platform], cpu: [process.arch] })
  const bin = 'node_modules/' + native + '/bin/'
  const libc = process.platform === 'linux' && process.report.getReport().header.glibcVersionRuntime ? 'glibc' : 'musl'
  const addon = bin + (process.platform === 'linux' ? libc + '/' : '') + 'system.node'
  put(addon, 'inert')
  if (process.platform === 'linux') put(bin + 'landlock-run', 'inert', 0o755)

  // Preserve the installed dependencies' exact manifests, including their legacy sub-entries.
  const originals = new Map()
  const deps = { helper: '1', [system]: '1', [runnerName]: 'workspace:*' }
  for (const [name, entries] of [
    ['@google/genai', ['node', 'web']], ['web-streams-polyfill', ['es6', 'ponyfill', 'ponyfill/es2018']],
    ['@types/geojson', []], ['math-intrinsics', []],
  ]) {
    const modules = join(import.meta.dirname, '../../node_modules')
    const dir = existsSync(join(modules, name)) ? join(modules, name) : join(modules, '.pnpm/node_modules', name)
    for (const entry of ['', ...entries]) {
      const path = 'node_modules/' + name + '/' + (entry && entry + '/') + 'package.json'
      const bytes = readFileSync(join(dir, entry, 'package.json'))
      originals.set(path, bytes)
      put(path, bytes)
    }
    const metadata = JSON.parse(originals.get('node_modules/' + name + '/package.json'))
    deps[name] = metadata.version
    for (const child of Object.keys(metadata.dependencies ?? {})) dependency(child)
  }
  dependency('engine', { dependencies: deps })
  const output = join(root, 'generated')
  run(join(import.meta.dirname, 'stage.mjs'), checkout, join(source, 'balanced'), output, '--materialized')
  const runtime = join(output, 'runtime')
  const spec = JSON.parse(readFileSync(join(runtime, closure)))
  const stage = join(root, 'stage')
  const prepare = (...args) => run(tool, 'stage', runtime, join(output, 'balanced'), stage, '--materialized', ...selection, ...args)
  const sign = (...args) => run(tool, 'sign', stage, key, ...args)
  return { tool, runtime, stage, prepare, sign, spec, marker, publisher, checkout, originals, bin, addon }
}

test('materialized release preserves installed manifests and shares the publisher across JS and Python verifiers', async t => {
  const { tool, stage, prepare, sign, marker, runtime, checkout, originals, spec, publisher } = materialized(t, true)
  prepare()
  assert.throws(() => sign(), /Supply --build-python/u)
  assert.equal(existsSync(join(stage, manifest)), false)
  sign(...selection)
  const bytes = readFileSync(join(stage, manifest))
  assert.equal(run(tool, 'verify', stage), sha(bytes))
  const { files, keyId } = JSON.parse(bytes)
  assert.ok(!Object.values(files).some(value => value.startsWith('link:')))
  const staged = join(stage, 'runtime')
  assert.deepEqual(readFileSync(join(staged, closure)), readFileSync(join(runtime, closure)))
  assert.equal(files['runtime/' + closure], sha(readFileSync(join(runtime, closure))))
  for (const [name, original] of originals) {
    for (const dir of [checkout, runtime, staged]) assert.deepEqual(readFileSync(join(dir, name)), original)
    assert.equal(spec.files[name], sha(original))
    assert.equal(files['runtime/' + name], sha(original))
    assert.equal(Object.hasOwn(spec.packages, name), Object.hasOwn(JSON.parse(original), 'version'))
  }
  assert.equal(JSON.parse(originals.get('node_modules/@types/geojson/package.json')).main, '')
  assert.equal(JSON.parse(originals.get('node_modules/math-intrinsics/package.json')).main, false)
  const trusted = await import(pathToFileURL(join(publisher, 'packages/gis/launcher-core/src/release-pin.ts')))
  assert.equal(trusted.fingerprint, keyId)
  for (const dir of [runner, hoisted]) {
    const name = dir + '/' + pin
    assert.equal(existsSync(join(runtime, name)), false)
    assert.equal(readFileSync(join(staged, name), 'utf8'), trusted.publisher + '\n')
    assert.equal(files['runtime/' + name], sha(trusted.publisher + '\n'))
    const verifier = await import(pathToFileURL(join(staged, dir, 'lib/extension-integrity.js')))
    assert.equal(verifier.extensionKeyDomain(keyId), 'release')
    const fingerprint = execFileSync(buildPython, ['-I', '-B', '-S', '-c', `
import sys
sys.path.insert(0, sys.argv[1])
from extension import RELEASE_FINGERPRINT
print(RELEASE_FINGERPRINT)
`, join(staged, dir, 'host')], { encoding: 'utf8', timeout: 10_000 })
    assert.equal(fingerprint.trim(), keyId)
  }
  assert.equal(existsSync(marker), false)
  writeFileSync(join(staged, hoisted, pin), 'replaced\n')
  assert.throws(() => run(tool, 'verify', stage), /HASH_INVALID/u)
})

test('only owned sub-entries may omit versions and traverse within their package', t => {
  const { runtime, stage, spec, prepare } = materialized(t)
  function reject(name, metadata, reason) {
    const path = join(runtime, name)
    const original = readFileSync(path)
    const bytes = JSON.stringify(metadata)
    writeFileSync(path, bytes)
    const updated = structuredClone(spec)
    updated.files[name] = sha(bytes)
    if (!Object.hasOwn(metadata, 'version')) delete updated.packages[name]
    writeFileSync(join(runtime, closure), JSON.stringify(updated))
    assert.throws(prepare, reason)
    writeFileSync(path, original)
  }
  const shim = JSON.parse(readFileSync(join(runtime, legacy)))
  for (const main of ['../../other/index.js', '../../../../../outside', '../dir/../../escape']) {
    reject(legacy, { ...shim, main }, /Escaping nested package entry/u)
  }
  for (const field of ['module', 'types', 'typings', 'browser', 'exports']) {
    reject(legacy, { ...shim, [field]: '../../other' }, /Escaping nested package entry/u)
  }
  for (const fields of [
    { browser: { './index.js': '../../other' } }, { browser: { '../../other': false } },
    { exports: { '.': { import: ['./index.js', '../../other'] } } },
    { typesVersions: { '*': { '*': ['../../other/*'] } } },
  ]) reject(legacy, fields, /Escaping nested package entry/u)
  reject(legacy, { ...shim, name: 'unrelated' }, /Invalid nested package entry/u)
  reject(legacy, { ...shim, dependencies: { other: '1' } }, /Invalid nested package entry/u)
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies', 'scripts', 'bin']) {
    reject(legacy, { [field]: { other: '1' } }, /Invalid nested package entry/u)
  }
  reject(legacy, { ...shim, version: '1.0.0' }, /Package version or name mismatch/u)
  for (const name of ['package.json', 'apps/cli/package.json', 'packages/gis/vector-fixture/package.json',
    'node_modules/helper/package.json', 'node_modules/@google/genai/package.json']) {
    reject(name, { name: spec.packages[name].name, main: 'index.js' }, /Package version or name mismatch/u)
  }
  const helper = 'node_modules/helper/package.json'
  for (const main of [true, 123, {}, [], null]) {
    reject(helper, { ...spec.packages[helper], main }, /Invalid package entry/u)
  }
  reject(legacy, { ...shim, main: true, module: '../index.js' }, /Invalid package entry/u)
  assert.equal(existsSync(stage), false)
})

test('removing native packages and all dependency evidence cannot waive POSIX runtime requirements',
  { skip: process.platform === 'win32' }, t => {
    const { runtime, stage, spec, prepare } = materialized(t)
    const engine = 'node_modules/engine/package.json'
    const metadata = JSON.parse(readFileSync(join(runtime, engine)))
    delete metadata.dependencies[system]
    const bytes = JSON.stringify(metadata)
    writeFileSync(join(runtime, engine), bytes)
    spec.files[engine] = sha(bytes)
    for (const pkg of [native, system]) {
      const dir = 'node_modules/' + pkg
      rmSync(join(runtime, dir), { recursive: true })
      delete spec.packages[dir + '/package.json']
      for (const file of Object.keys(spec.files)) if (file.startsWith(dir + '/')) delete spec.files[file]
      writeFileSync(join(runtime, closure), JSON.stringify(spec))
      assert.throws(prepare, pkg === native ? /Missing target native package/u : /Missing native entry/u)
      assert.equal(existsSync(stage), false)
    }
  })

test('materialization cannot supply publisher keys or omit target binaries even with updated hashes', t => {
  const { runtime, stage, spec, prepare, bin, addon } = materialized(t)
  for (const target of [(process.platform === 'linux' ? 'darwin' : 'linux') + '-' + process.arch,
    process.platform + '-' + (process.arch === 'x64' ? 'arm64' : 'x64')]) {
    assert.throws(() => prepare('--target', target), /platform or architecture mismatch/u)
  }
  for (const dir of [runner, hoisted]) {
    const name = dir + '/' + pin
    writeFileSync(join(runtime, name), 'payload key')
    writeFileSync(join(runtime, closure), JSON.stringify({ ...spec, files: { ...spec.files, [name]: sha('payload key') } }))
    assert.throws(prepare, /Unexpected publisher key/u)
    rmSync(join(runtime, name))
  }
  if (process.platform !== 'win32') {
    for (const name of process.platform === 'linux' ? [addon, bin + 'landlock-run'] : [addon]) {
      const files = { ...spec.files }
      delete files[name]
      rmSync(join(runtime, name))
      writeFileSync(join(runtime, closure), JSON.stringify({ ...spec, files }))
      assert.throws(prepare, /Missing or unusable target native binary/u)
      writeFileSync(join(runtime, name), 'inert')
    }
  }
  assert.equal(existsSync(stage), false)
})

test('signing requires every publisher copy and the exact legacy file inventory', t => {
  const { stage, prepare, sign, spec } = materialized(t)
  prepare()
  const runtime = join(stage, 'runtime')
  const path = join(runtime, hoisted, pin)
  const expected = readFileSync(path)
  const reject = reason => {
    assert.throws(() => sign(...selection), reason)
    assert.equal(existsSync(join(stage, manifest)), false)
    assert.equal(existsSync(join(stage, manifest + '.sig')), false)
  }
  writeFileSync(path, 'other publisher')
  reject(/Publisher key mismatch/u)
  rmSync(path)
  reject(/Publisher key mismatch/u)
  writeFileSync(path, expected)
  const shim = join(runtime, legacy)
  writeFileSync(shim, '{}')
  reject(/Runtime digest mismatch/u)
  rmSync(shim)
  reject(/Missing runtime file/u)
  delete spec.files[legacy]
  writeFileSync(join(runtime, closure), JSON.stringify(spec))
  writeFileSync(shim, '{}')
  reject(/Runtime digest mismatch/u)
})

test('staging rejects traversal, incomplete closures and invalid package versions before copying', t => {
  const { stage, runtime, prepare, spec } = materialized(t)
  const file = join(runtime, closure)
  for (const name of ['../escape', 'nested/../escape', '/absolute', 'C:/escape', 'x\\escape', 'x:stream', 'x./escape']) {
    writeFileSync(file, JSON.stringify({ ...spec, files: { ...spec.files, [name]: '0'.repeat(64) } }))
    assert.throws(prepare, /Unsafe closure path/u)
  }
  const runner = 'scripts/gis-authoring/runner.bundle.mjs'
  mkdirSync(dirname(join(runtime, runner)))
  writeFileSync(join(runtime, runner), 'export {}')
  writeFileSync(file, JSON.stringify({ ...spec, files: { ...spec.files, [runner]: sha('export {}') } }))
  assert.throws(prepare, /Developer closure must match/u)
  rmSync(join(runtime, runner))
  const pkgPath = 'apps/cli/package.json'
  const pkg = spec.packages[pkgPath]
  for (const [fields, reason] of [[{ main: '../outside.js' }, /Unsafe closure path/u],
    [{ os: ['!' + process.platform] }, /Package target mismatch/u], [{ cpu: ['other'] }, /Package target mismatch/u]]) {
    writeFileSync(join(runtime, pkgPath), JSON.stringify({ ...pkg, ...fields }))
    spec.files[pkgPath] = sha(readFileSync(join(runtime, pkgPath)))
    writeFileSync(file, JSON.stringify(spec))
    assert.throws(prepare, reason)
  }
  pkg.version = '01.2.3'
  writeFileSync(join(runtime, pkgPath), JSON.stringify(pkg))
  spec.files[pkgPath] = sha(readFileSync(join(runtime, pkgPath)))
  writeFileSync(file, JSON.stringify(spec))
  assert.throws(prepare, /Package version or name mismatch/u)
  const missing = 'scripts/gis-doctor/capability-spec.json'
  delete spec.files[missing]
  rmSync(join(runtime, missing))
  writeFileSync(file, JSON.stringify(spec))
  assert.throws(prepare, /Missing runtime file/u)
  assert.equal(existsSync(stage), false)
})

test('signing independently rechecks the staged target, package pins, required files and bytes', t => {
  const { stage, prepare, sign, spec, marker } = materialized(t)
  prepare()
  const runtime = join(stage, 'runtime')
  const file = join(runtime, closure)
  function reject(reason) {
    assert.throws(() => sign(...selection), reason)
    assert.equal(existsSync(join(stage, manifest)), false)
    assert.equal(existsSync(join(stage, manifest + '.sig')), false)
  }
  for (const [field, value] of [['nodeAbi', '0'], ['nodeVersion', '1.0.0'], ['platform', 'other'], ['arch', 'other']]) {
    writeFileSync(file, JSON.stringify({ ...spec, [field]: value }))
    reject(/ABI mismatch|platform or architecture mismatch/u)
  }
  const packagePath = 'packages/gis/vector-fixture/package.json'
  const packageFile = join(runtime, packagePath)
  const original = readFileSync(packageFile)
  const updated = structuredClone(spec)
  updated.packages[packagePath].version = '2.0.0'
  writeFileSync(packageFile, JSON.stringify(updated.packages[packagePath]))
  updated.files[packagePath] = sha(readFileSync(packageFile))
  writeFileSync(file, JSON.stringify(updated))
  reject(/Missing installed package/u)
  writeFileSync(packageFile, original)
  const packages = structuredClone(spec.packages)
  packages['node_modules/helper/package.json'].version = '9.0.0'
  writeFileSync(file, JSON.stringify({ ...spec, packages }))
  reject(/Package version or name mismatch/u)
  writeFileSync(file, JSON.stringify(spec))
  const worker = join(runtime, 'packages/gis/vector-fixture/lib/worker.py')
  writeFileSync(worker, 'changed')
  reject(/Runtime digest mismatch/u)
  rmSync(worker)
  reject(/Missing runtime file/u)
  rmSync(join(runtime, 'apps/cli/lib/bin.js'))
  reject(/INCOMPLETE_RELEASE/u)
  assert.equal(existsSync(marker), false)
})

test('Python runtime pin covers the interpreter, stdlib and exact inventory outside trusted', t => {
  const { root } = fixture(t)
  const python = join(root, 'python')
  const interpreter = process.platform === 'win32' ? 'python.exe' : 'bin/python3'
  const binary = join(python, interpreter)
  mkdirSync(dirname(binary), { recursive: true })
  copyFileSync(buildPython, binary)
  const descriptor = join(root, 'python-runtime.json')
  const generate = (...args) => run(signer, 'python-manifest', python, interpreter, ...args)
  assert.throws(() => generate(), /Supply --build-python/u)
  assert.throws(() => generate('--build-python', binary), /outside the input tree/u)
  assert.throws(() => generate(...selection), /Missing Python standard library/u)
  assert.throws(() => run(signer, 'python-manifest', python, '../python3', ...selection), /Unsafe closure path/u)
  assert.equal(existsSync(descriptor), false)
  const version = execFileSync(buildPython, ['-I', '-B', '-S', '-c', 'import platform; print(platform.python_version())'],
    { encoding: 'utf8', timeout: 10_000, env: { SystemRoot: process.env.SystemRoot } }).trim()
  const lib = process.platform === 'win32' ? 'Lib' : 'lib/python' + version.split('.').slice(0, 2).join('.')
  const libraries = ['encodings', 'ctypes', 'sqlite3'].map(name => lib + '/' + name + '/__init__.py')
  for (const library of libraries) {
    mkdirSync(dirname(join(python, library)), { recursive: true })
    writeFileSync(join(python, library), 'stdlib')
  }
  const pin = generate(...selection)
  const bytes = readFileSync(descriptor)
  const spec = JSON.parse(bytes)
  assert.equal(pin, sha(bytes))
  assert.match(spec.version, /^3\.\d+\.\d+$/u)
  const digest = sha(readFileSync(buildPython))
  assert.deepEqual(spec, {
    format: 'gis-python-runtime.v1', platform: process.platform, arch: process.arch, version,
    interpreter, sha256: digest, fileCount: 4,
    files: { [interpreter]: digest, ...Object.fromEntries(libraries.map(name => [name, sha('stdlib')])) },
  })
  const verify = (expected = pin) => run(signer, 'verify-python', python, expected, ...selection)
  assert.equal(verify(), pin)
  const other = (process.platform === 'linux' ? 'win32' : 'linux') + '-' + process.arch
  assert.throws(() => run(signer, 'verify-python', python, pin, ...selection, '--target', other), /platform or architecture mismatch/u)
  assert.throws(() => verify('0'.repeat(64)), /Python manifest pin mismatch/u)
  const extra = join(python, 'extra.py')
  writeFileSync(extra, 'extra')
  assert.throws(() => verify(), /Python closure digest mismatch/u)
  rmSync(extra)
  writeFileSync(join(python, libraries[0]), 'changed')
  assert.throws(() => verify(), /Python closure digest mismatch/u)
  writeFileSync(binary, 'changed')
  assert.throws(() => verify(), /Python interpreter missing or digest mismatch/u)
})
