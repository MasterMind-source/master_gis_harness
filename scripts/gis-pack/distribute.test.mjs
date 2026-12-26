/** Verify unpacked platform layouts and the offline first-run installer against signed fixture releases. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, sign } from 'node:crypto'
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { extract, list } from 'tar'
import { fixture, run, signer } from '../../packages/gis/launcher-core/tests/release-fixture.mjs'
import { assembleDistribution, installDistribution } from './distribute.mjs'

const sha = value => createHash('sha256').update(value).digest('hex')
const releaseManifest = 'gis-release-manifest.v2.json'
const archiveManifest = 'archive-manifest.json'
const buildPython = process.platform === 'win32'
  ? realpathSync(process.env.GIS_BUILD_PYTHON ?? join(process.env.pythonLocation, 'python.exe')) : undefined

function put(file, bytes, mode = 0o644) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, bytes, { mode })
}

function binary(target) {
  const header = Buffer.alloc(128)
  const [platform, arch] = target.split('-')
  if (platform === 'linux') {
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(header)
    header.writeUInt16LE(3, 16)
    header.writeUInt16LE(arch === 'x64' ? 62 : 183, 18)
  } else if (platform === 'darwin') {
    header.writeUInt32LE(0xfeedfacf, 0)
    header.writeUInt32LE(arch === 'x64' ? 0x01000007 : 0x0100000c, 4)
    header.writeUInt32LE(2, 12)
  } else {
    header.write('MZ')
    header.writeUInt32LE(64, 60)
    header.write('PE\0\0', 64)
    header.writeUInt16LE(arch === 'x64' ? 0x8664 : 0xaa64, 68)
    header.writeUInt16LE(2, 86)
    header.writeUInt16LE(0x20b, 88)
  }
  return header
}

async function inputs(t, target, { nativePython } = {}) {
  const { root: temp, source, marker } = fixture(t)
  const root = realpathSync(temp)
  const release = realpathSync(source)
  const trusted = join(root, 'publisher')
  const key = join(root, 'publisher.key')
  const trustedSha256 = run(signer, 'release-build', trusted, key)
  const anchor = 'packages/gis/sandbox-runner/hardware/release-spki.txt'
  copyFileSync(join(trusted, anchor), join(release, 'runtime', anchor))
  const { signingPayload } = await import(pathToFileURL(join(trusted, 'packages/gis/launcher-core/src/release.ts')))
  const [platform, arch] = target.split('-')
  const signFixture = (fields = {}) => {
    put(join(release, 'runtime/gis-runtime-closure.json'), JSON.stringify({
      format: 'gis-runtime-closure.v1', platform, arch, nodeVersion: process.versions.node,
      nodeAbi: process.versions.modules, ...fields,
    }))
    const manifest = signingPayload(release, 'release')
    put(join(release, releaseManifest), manifest)
    put(join(release, releaseManifest + '.sig'), sign(null, manifest, createPrivateKey(readFileSync(key))))
    return sha(manifest)
  }
  const releaseSha256 = signFixture()

  const launcher = join(root, platform === 'win32' ? 'prebuilt-launcher.exe' : 'prebuilt-launcher')
  const node = join(root, platform === 'win32' ? 'prebuilt-node.exe' : 'prebuilt-node')
  put(launcher, binary(target), 0o755)
  put(node, Buffer.concat([binary(target), Buffer.from('Node fixture')]), 0o755)
  const python = join(root, 'python')
  const interpreter = platform === 'win32' ? 'python.exe' : 'bin/python3'
  const py = nativePython ? readFileSync(nativePython) : binary(target)
  put(join(python, interpreter), py, 0o755)
  const version = nativePython ? execFileSync(nativePython, ['-I', '-B', '-S', '-c',
    'import platform; print(platform.python_version())'], { encoding: 'utf8' }).trim() : '3.13.1'
  const lib = platform === 'win32' ? 'Lib' : 'lib/python' + version.split('.').slice(0, 2).join('.')
  const files = { [interpreter]: sha(py) }
  for (const name of ['encodings', 'ctypes', 'sqlite3']) {
    const file = lib + '/' + name + '/__init__.py'
    const data = '# stdlib inventory fixture\n'
    put(join(python, file), data)
    files[file] = sha(data)
  }
  const pythonManifest = join(root, 'python-runtime.json')
  const descriptor = JSON.stringify({
    format: 'gis-python-runtime.v1', platform, arch, version, interpreter, sha256: sha(py),
    fileCount: Object.keys(files).length, files,
  }) + '\n'
  put(pythonManifest, descriptor)

  return {
    root, marker, releaseSha256, pythonManifest, interpreter, signFixture,
    options: { target, launcher, node, nodeSha256: sha(readFileSync(node)), python, pythonManifestSha256: sha(descriptor),
      trusted, trustedSha256, release, output: join(root, 'gis.tar.gz'), buildPython },
  }
}

async function unpack(root, archive) {
  const directory = join(root, 'unpacked')
  mkdirSync(directory)
  await extract({ cwd: directory, file: archive, strict: true, preserveOwner: false })
  return directory
}

const layouts = [
  ['linux-x64', '', '', ''],
  ['darwin-arm64', 'GIS-Launcher.app/Contents/MacOS/', 'GIS-Launcher.app/Contents/Resources/', ''],
  ['win32-x64', '', '', '.exe'],
]
for (const [target, binaries, resources, suffix] of layouts) {
  test('assembles a self-contained ' + target + ' layout from prebuilt inputs', {
    skip: process.platform === 'win32' && !target.startsWith('win32'),
  }, async t => {
    const { root, marker, options, releaseSha256, interpreter } = await inputs(t, target)
    const { archive, archiveSha256, manifestSha256 } = await assembleDistribution(options)
    assert.equal(sha(readFileSync(archive)), archiveSha256)
    const unpacked = await unpack(root, archive)
    const top = path => join(unpacked, path)
    assert.deepEqual(readFileSync(top(binaries + 'GIS-Launcher' + suffix)), readFileSync(options.launcher))
    assert.deepEqual(readFileSync(top(binaries + 'node' + suffix)), readFileSync(options.node))
    assert.ok(lstatSync(top(resources + 'python/' + interpreter)).isFile())
    assert.equal(sha(readFileSync(top(resources + 'python-runtime.json'))), options.pythonManifestSha256)
    assert.equal(sha(readFileSync(top(resources + 'trusted/launcher.json'))), options.trustedSha256)
    assert.equal(sha(readFileSync(top(resources + 'releases/' + releaseSha256 + '/' + releaseManifest))), releaseSha256)
    assert.ok(lstatSync(top('install.mjs')).isFile())
    if (binaries) assert.match(readFileSync(top('GIS-Launcher.app/Contents/Info.plist'), 'utf8'),
      /<key>CFBundleExecutable<\/key><string>GIS-Launcher<\/string>/u)
    const bytes = readFileSync(top(archiveManifest))
    assert.equal(sha(bytes), manifestSha256)
    assert.equal(JSON.parse(bytes).target, target)

    let trustedMode
    await list({ file: archive, onReadEntry(entry) {
      assert.ok(['File', 'Directory'].includes(entry.type), entry.path)
      assert.equal(entry.path.split('/').includes('..'), false)
      if (entry.path.replace(/\/$/u, '') === resources + 'trusted') trustedMode = entry.mode & 0o777
    } })
    assert.equal(trustedMode, 0o500)
    assert.equal(existsSync(marker), false)
  })
}

const fixtureTarget = process.platform === 'win32' ? 'win32-x64' : 'linux-x64'

test('rejects a tampered Python manifest or runtime file before publishing the archive', async t => {
  const { options, pythonManifest, interpreter } = await inputs(t, fixtureTarget)
  const bytes = readFileSync(pythonManifest)
  writeFileSync(pythonManifest, bytes.toString().replace('3.13.1', '3.13.2'))
  await assert.rejects(assembleDistribution(options), /Python manifest pin mismatch/u)
  writeFileSync(pythonManifest, bytes)
  writeFileSync(join(options.python, interpreter), 'changed')
  await assert.rejects(assembleDistribution(options), /Python interpreter missing or digest mismatch/u)
  assert.equal(existsSync(options.output), false)
})

test('rejects a native target mismatch, corrupt signature, signed target mismatch and missing Node pin', async t => {
  const { options, signFixture } = await inputs(t, fixtureTarget)
  const executable = readFileSync(options.launcher)
  writeFileSync(options.launcher, binary(fixtureTarget.replace('x64', 'arm64')))
  await assert.rejects(assembleDistribution(options), /Executable platform or architecture mismatch/u)
  writeFileSync(options.launcher, executable)
  const signature = join(options.release, releaseManifest + '.sig')
  writeFileSync(signature, Buffer.alloc(64))
  await assert.rejects(assembleDistribution(options), /SIGNATURE_INVALID/u)
  signFixture({ arch: 'arm64' })
  await assert.rejects(assembleDistribution(options), /Signed runtime platform or architecture mismatch/u)
  signFixture()
  await assert.rejects(assembleDistribution({ ...options, nodeSha256: '0'.repeat(64) }), /Node executable pin mismatch/u)
  assert.equal(existsSync(options.output), false)
})

test('rejects link entries and input paths containing traversal', async t => {
  const { options, root } = await inputs(t, fixtureTarget)
  const link = join(options.release, 'runtime', 'link')
  symlinkSync(root, link, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(assembleDistribution(options), /Symlink|[Rr]eparse point/u)
  rmSync(link)
  await assert.rejects(assembleDistribution({ ...options, node: root + '/sub/../' + options.node.split(/[\\/]/u).at(-1) }),
    /Unsafe distribution path/u)
  assert.equal(existsSync(options.output), false)
})

test('first run installs a frozen private release and verifies later retries', { skip: process.platform !== 'linux' }, async t => {
  const nativePython = realpathSync('/usr/bin/python3')
  const { root, options, releaseSha256 } = await inputs(t, 'linux-' + process.arch, { nativePython })
  const { archive, manifestSha256 } = await assembleDistribution(options)
  const unpacked = await unpack(root, archive)
  const dataHome = join(root, 'user-data')
  const destination = join(dataHome, 'org.mastergis.launcher')
  const release = join(destination, 'releases', releaseSha256)
  const installed = execFileSync(process.execPath, [join(unpacked, 'install.mjs'), 'install', '--manifest-sha256', manifestSha256],
    { cwd: unpacked, encoding: 'utf8', env: { XDG_DATA_HOME: dataHome } }).trim()
  assert.equal(installed, release)
  assert.equal(lstatSync(dirname(release)).mode & 0o777, 0o700)
  for (const [path, mode] of [['', 0o500], ['runtime', 0o500], [releaseManifest, 0o400], ['runtime/apps/cli/lib/bin.js', 0o400]]) {
    const stat = lstatSync(join(release, path))
    assert.equal(stat.uid, process.getuid())
    assert.equal(stat.mode & 0o777, mode)
  }
  const request = { archive: unpacked, manifestSha256, destination }
  assert.equal(installDistribution(request), release)
  const worker = join(release, 'runtime/apps/cli/lib/bin.js')
  chmodSync(worker, 0o600)
  writeFileSync(worker, 'installed file tampered')
  chmodSync(worker, 0o400)
  assert.throws(() => installDistribution(request), /HASH_INVALID/u)
})

test('refuses tampered contents, manifests and symlinks before creating a private release', {
  skip: process.platform !== 'linux',
}, async t => {
  const { root, options, releaseSha256 } = await inputs(t, 'linux-' + process.arch)
  const { archive, manifestSha256 } = await assembleDistribution(options)
  const unpacked = await unpack(root, archive)
  const destination = join(root, 'owner')
  const request = { archive: unpacked, manifestSha256, destination }
  const manifest = join(unpacked, archiveManifest)
  const bytes = readFileSync(manifest)
  const traversal = JSON.parse(bytes)
  traversal.entries['../outside'] = sha('unlisted')
  const tamperedManifest = JSON.stringify(traversal)
  writeFileSync(manifest, tamperedManifest)
  assert.throws(() => installDistribution(request), /Archive manifest pin mismatch/u)
  assert.throws(() => installDistribution({ ...request, manifestSha256: sha(tamperedManifest) }), /Missing archive entries/u)
  writeFileSync(manifest, bytes)

  const payload = join(unpacked, 'releases', releaseSha256, 'runtime/apps/cli/lib/bin.js')
  const saved = join(root, 'saved')
  renameSync(payload, saved)
  symlinkSync(saved, payload)
  assert.throws(() => installDistribution(request), /Symlink in archive input/u)
  rmSync(payload)
  put(payload, 'tampered')
  assert.throws(() => installDistribution(request), /Archive file digest mismatch/u)
  assert.equal(existsSync(destination), false)
})
