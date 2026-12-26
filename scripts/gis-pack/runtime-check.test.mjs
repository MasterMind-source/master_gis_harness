/** Exercise the independent signer against inert target bytes and an explicitly selected build Python. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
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

function materialized(t) {
  const { root, source, runtime, marker, trusted } = archiveFixture(t)
  const key = join(root, 'publisher.key')
  const publisher = join(root, 'publisher')
  run(signer, 'release-build', publisher, key)
  const tool = join(publisher, 'scripts/gis-pack/sign.mjs')
  for (const path of Object.keys(JSON.parse(readFileSync(join(trusted, 'launcher.json'))).files)) {
    if (!path.startsWith('scripts/gis-doctor/') && !path.startsWith('packages/gis/sandbox-runner/')) continue
    mkdirSync(dirname(join(runtime, path)), { recursive: true })
    copyFileSync(join(trusted, path), join(runtime, path))
  }
  const spec = {
    format: 'gis-runtime-closure.v1', platform: process.platform, arch: process.arch,
    nodeVersion: process.versions.node, nodeAbi: process.versions.modules, packages: {}, files: {},
  }
  const pin = 'packages/gis/sandbox-runner/hardware/release-spki.txt'
  for (const path of readdirSync(runtime, { recursive: true })) {
    const name = path.split(sep).join('/')
    const file = join(runtime, path)
    if (!statSync(file).isFile() || name === closure || name === pin) continue
    if (name.endsWith('package.json')) {
      const metadata = JSON.parse(readFileSync(file))
      metadata.name ??= 'fixture-' + Object.keys(spec.packages).length
      metadata.version ??= '1.0.0-rc.1'
      spec.packages[name] = { name: metadata.name, version: metadata.version }
      writeFileSync(file, JSON.stringify(metadata))
    }
    spec.files[name] = sha(readFileSync(file))
  }
  writeFileSync(join(runtime, closure), JSON.stringify(spec))
  const stage = join(root, 'stage')
  const prepare = () => run(tool, 'stage', runtime, join(source, 'balanced'), stage, '--materialized', ...selection)
  const sign = (...args) => run(tool, 'sign', stage, key, ...args)
  return { tool, runtime, stage, prepare, sign, spec, marker }
}

test('materialized stage signs exact package versions, ABI and inventory with explicit build Python', t => {
  const { tool, stage, prepare, sign, marker } = materialized(t)
  prepare()
  assert.throws(() => sign(), /Supply --build-python/u)
  assert.equal(existsSync(join(stage, manifest)), false)
  sign(...selection)
  const bytes = readFileSync(join(stage, manifest))
  assert.equal(run(tool, 'verify', stage), sha(bytes))
  const { files } = JSON.parse(bytes)
  assert.ok(files['runtime/' + closure])
  assert.ok(!Object.values(files).some(value => value.startsWith('link:')))
  assert.equal(existsSync(marker), false)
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
