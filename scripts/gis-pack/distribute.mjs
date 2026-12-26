/** Assemble prebuilt GIS distributions and install their signed releases with the trusted offline installer. */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync, closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readSync, readdirSync, realpathSync, rmSync, writeFileSync, writeSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const format = 'gis-distribution.v1'
const archiveManifest = 'archive-manifest.json'
const releaseManifest = 'gis-release-manifest.v2.json'
const pythonManifest = 'python-runtime.json'
const trustedSigner = 'scripts/gis-pack/sign.mjs'
const identifier = 'org.mastergis.launcher'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

function digest(value, label) {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/u.test(value)) throw new Error('Expected SHA-256 for ' + label)
  return value
}

function layout(target) {
  const match = typeof target === 'string' && /^(linux|darwin|win32)-(x64|arm64)$/u.exec(target)
  if (!match) throw new Error('Expected a supported platform-architecture target')
  const [, platform, arch] = match
  const app = platform === 'darwin' ? 'GIS-Launcher.app/Contents/' : ''
  const binaries = app && app + 'MacOS/'
  const resources = app && app + 'Resources/'
  const suffix = platform === 'win32' ? '.exe' : ''
  return { platform, arch, app, resources, launcher: binaries + 'GIS-Launcher' + suffix, node: binaries + 'node' + suffix }
}

function input(path, directory) {
  if (typeof path !== 'string' || !path || path.split(/[\\/]/u).includes('..')) throw new Error('Unsafe distribution path')
  const absolute = resolve(path)
  if (absolute !== realpathSync(absolute)) throw new Error('Symlink or noncanonical distribution path: ' + path)
  const stat = lstatSync(absolute)
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe distribution entry: ' + path)
  return absolute
}

function contains(root, path) {
  const name = relative(root, path)
  return name !== '..' && !name.startsWith('..' + sep) && !isAbsolute(name)
}

function safeComponent(name) {
  if (!name || /[\\:<>"/|?*\x00-\x1f]|[. ]$/u.test(name)
    || /^(?:con|prn|aux|nul|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/iu.test(name)) throw new Error('Unsafe archive path: ' + name)
}

// Copy and hash on the same open file handle. Archive members may be large.
function fileDigest(path, destination) {
  const source = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  let output
  try {
    const info = fstatSync(source)
    if (!info.isFile() || info.nlink !== 1) throw new Error('Unsafe archive file: ' + path)
    if (destination) output = openSync(destination, 'wx', (info.mode & 0o111) ? 0o700 : 0o600)
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(128 * 1024)
    let length
    while ((length = readSync(source, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, length))
      if (output !== undefined) {
        let offset = 0
        while (offset < length) offset += writeSync(output, buffer, offset, length - offset)
      }
    }
    return hash.digest('hex')
  } finally {
    try {
      if (output !== undefined) closeSync(output)
    } finally { closeSync(source) }
  }
}

// Inventory directories as well, including empty ones. Reject names that collide on a target filesystem.
function walk(root, destination, skipManifest = false, expected) {
  const entries = Object.create(null)
  function visit(directory, out, prefix) {
    const names = new Set()
    for (const child of readdirSync(directory).sort()) {
      if (skipManifest && !prefix && child === archiveManifest) continue
      safeComponent(child)
      const key = child.normalize('NFD').toLowerCase()
      if (names.has(key)) throw new Error('Ambiguous archive path: ' + child)
      names.add(key)
      const name = prefix + child
      const source = join(directory, child)
      const stat = lstatSync(source)
      if (stat.isSymbolicLink()) throw new Error('Symlink in archive input: ' + name)
      if (expected && !Object.hasOwn(expected, name)) throw new Error('Unexpected archive entry: ' + name)
      const target = out && join(out, child)
      if (stat.isDirectory()) {
        if (realpathSync(source) !== source) throw new Error('Noncanonical archive directory: ' + name)
        entries[name] = null
        if (expected && expected[name] !== null) throw new Error('Archive entry type mismatch: ' + name)
        if (target) mkdirSync(target, { mode: 0o700 })
        visit(source, target, name + '/')
      } else {
        if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe archive entry: ' + name)
        entries[name] = fileDigest(source, target)
        if (expected && entries[name] !== expected[name]) throw new Error('Archive file digest mismatch: ' + name)
      }
    }
  }
  visit(root, destination, '')
  if (expected && Object.keys(expected).length !== Object.keys(entries).length) throw new Error('Missing archive entries')
  return entries
}

function copyTree(source, destination) {
  if (contains(source, destination)) throw new Error('Archive output overlaps an input tree')
  mkdirSync(destination, { recursive: true, mode: 0o700 })
  walk(source, destination)
}

function json(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function run(command, args, cwd, env = {}) {
  try {
    return execFileSync(command, args, {
      cwd, env: { SystemRoot: process.env.SystemRoot, ...env }, encoding: 'utf8',
      timeout: 180_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } catch (error) {
    const output = error.stderr?.trim()
    throw new Error(output || 'Could not complete ' + basename(command) + ' verification or installation', { cause: error })
  }
}

function sign(tool, ...args) {
  return run(process.execPath, ['--no-global-search-paths', tool, ...args], dirname(tool))
}

function checkTrusted(root, pin) {
  const seal = join(root, 'launcher.json')
  if (lstatSync(seal).size >= 65536 || fileDigest(seal) !== pin) throw new Error('Trusted launcher manifest pin mismatch')
  const { format: schema, domain, files } = json(seal)
  if (schema !== 'gis-launcher.v1' || domain !== 'release' || !files || typeof files !== 'object'
    || !Object.hasOwn(files, trustedSigner)) throw new Error('Expected a trusted publisher launcher build')
  const entries = walk(root)
  const names = Object.keys(entries).filter(name => name !== 'launcher.json' && entries[name] !== null)
  if (names.length !== Object.keys(files).length || names.some(name => entries[name] !== files[name])
    || Object.keys(entries).some(name => entries[name] === null && !names.some(file => file.startsWith(name + '/')))) {
    throw new Error('Trusted launcher inventory mismatch')
  }
  return join(root, trustedSigner)
}

// Require target executable headers without running any input. macOS inputs are single-architecture Mach-O files.
function checkBinary(path, { platform, arch }) {
  const fd = openSync(path, 'r')
  try {
    const header = Buffer.alloc(64)
    const x64 = arch === 'x64'
    let valid = readSync(fd, header, 0, header.length, 0) === header.length
    if (valid && platform === 'linux') {
      valid = header.subarray(0, 7).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]))
        && [2, 3].includes(header.readUInt16LE(16)) && header.readUInt16LE(18) === (x64 ? 62 : 183)
    } else if (valid && platform === 'darwin') {
      valid = header.readUInt32LE(0) === 0xfeedfacf && header.readUInt32LE(4) === (x64 ? 0x01000007 : 0x0100000c)
        && header.readUInt32LE(12) === 2
    } else if (valid) {
      const offset = header.readUInt32LE(60)
      const pe = Buffer.alloc(26)
      valid = header.readUInt16LE(0) === 0x5a4d && offset >= 64
        && readSync(fd, pe, 0, pe.length, offset) === pe.length && pe.readUInt32LE(0) === 0x4550
        && pe.readUInt16LE(4) === (x64 ? 0x8664 : 0xaa64) && (pe.readUInt16LE(22) & 0x2002) === 2
        && pe.readUInt16LE(24) === 0x20b
    }
    if (!valid) throw new Error('Executable platform or architecture mismatch: ' + basename(path))
  } finally { closeSync(fd) }
}

function checkClosure(release, { platform, arch }) {
  const spec = json(join(release, 'runtime/gis-runtime-closure.json'))
  if (spec.format !== 'gis-runtime-closure.v1' || spec.platform !== platform || spec.arch !== arch) {
    throw new Error('Signed runtime platform or architecture mismatch')
  }
  return spec
}

// Node lstat catches symlinks and junctions. Check all other reparse tags on Windows before publication.
const windowsAttributes = `
import ctypes, os, stat, sys
from ctypes import wintypes
set_attributes = ctypes.WinDLL('kernel32', use_last_error=True).SetFileAttributesW
set_attributes.argtypes = [wintypes.LPCWSTR, wintypes.DWORD]
set_attributes.restype = wintypes.BOOL
freeze = sys.argv[1] == 'freeze'
for root in sys.argv[2:]:
    pending = [root]
    while pending:
        path = pending.pop()
        info = os.lstat(path)
        attrs = info.st_file_attributes
        if attrs & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            sys.exit('Reparse point in distribution')
        if freeze and not attrs & stat.FILE_ATTRIBUTE_READONLY:
            if not set_attributes(path, (attrs & ~stat.FILE_ATTRIBUTE_NORMAL) | stat.FILE_ATTRIBUTE_READONLY):
                raise ctypes.WinError(ctypes.get_last_error())
        if stat.S_ISDIR(info.st_mode):
            pending.extend(os.path.join(path, name) for name in os.listdir(path))
`

function checkWindows(python, paths, action = 'check') {
  run(python, ['-I', '-B', '-S', '-c', windowsAttributes, action, ...paths], dirname(python))
}

function unlockAndRemove(root) {
  function visit(path) {
    const stat = lstatSync(path)
    if (stat.isDirectory()) {
      chmodSync(path, 0o700)
      for (const name of readdirSync(path)) visit(join(path, name))
    } else if (process.platform === 'win32' && stat.isFile()) chmodSync(path, 0o600)
  }
  visit(root)
  rmSync(root, { recursive: true })
}

const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>${identifier}</string>
  <key>CFBundleName</key><string>GIS Launcher</string>
  <key>CFBundleExecutable</key><string>GIS-Launcher</string>
  <key>CFBundlePackageType</key><string>APPL</string>
</dict>
</plist>
`

/**
 * Verify independently pinned build inputs and publish a tar.gz with no replacement of an existing output.
 * @param options - Target, prebuilt launcher, Node and its SHA-256, the Python directory and sibling manifest pin,
 * trusted build and its manifest pin, signed release, output filename, and build Python on a Windows build host.
 * @returns Archive filename and SHA-256 pins for both the archive and its manifest.
 */
export async function assembleDistribution(options) {
  const paths = layout(options.target)
  const nodePin = digest(options.nodeSha256, 'Node')
  const pythonPin = digest(options.pythonManifestSha256, 'the Python runtime manifest')
  const trustedPin = digest(options.trustedSha256, 'the trusted launcher manifest')
  const launcher = input(options.launcher, false)
  const node = input(options.node, false)
  const python = input(options.python, true)
  const pythonSpec = input(join(dirname(python), pythonManifest), false)
  const trusted = input(options.trusted, true)
  const release = input(options.release, true)
  const releaseSha256 = fileDigest(input(join(release, releaseManifest), false))
  const output = join(input(dirname(options.output), true), basename(options.output))
  if (!output.endsWith('.tar.gz')) throw new Error('Expected a .tar.gz output filename')
  if ([python, trusted, release].some(root => contains(root, output))) throw new Error('Archive output overlaps an input tree')
  const windows = process.platform === 'win32'
  if (windows && paths.platform !== 'win32') throw new Error('Assemble Unix archives on a Unix build host to preserve executable modes')
  const buildPython = windows ? input(options.buildPython, false) : undefined
  if (windows) {
    if ([python, trusted, release].some(root => contains(root, buildPython))) throw new Error('Select a separate build Python')
    checkWindows(buildPython, [launcher, node, python, pythonSpec, trusted, release])
  }

  const scratch = mkdtempSync(join(dirname(output), '.gis-archive-'))
  try {
    const root = join(scratch, 'root')
    const resources = join(root, paths.resources)
    const stagedTrusted = join(resources, 'trusted')
    const stagedPython = join(resources, 'python')
    const stagedRelease = join(resources, 'releases', releaseSha256)
    mkdirSync(dirname(join(root, paths.launcher)), { recursive: true, mode: 0o700 })
    for (const [source, name] of [[launcher, paths.launcher], [node, paths.node]]) {
      const path = join(root, name)
      const hash = fileDigest(source, path)
      if (name === paths.node && hash !== nodePin) throw new Error('Node executable pin mismatch')
      checkBinary(path, paths)
      chmodSync(path, 0o755)
    }
    copyTree(python, stagedPython)
    fileDigest(pythonSpec, join(resources, pythonManifest))
    copyTree(trusted, stagedTrusted)
    copyTree(release, stagedRelease)
    const tool = checkTrusted(stagedTrusted, trustedPin)
    const buildCheck = windows ? ['--build-python', buildPython] : []
    sign(tool, 'verify-python', stagedPython, pythonPin, '--target', options.target, ...buildCheck)
    const { interpreter } = json(join(resources, pythonManifest))
    checkBinary(join(stagedPython, interpreter), paths)
    if (sign(tool, 'verify', stagedRelease) !== releaseSha256) throw new Error('Signed release digest mismatch')
    checkClosure(stagedRelease, paths)

    fileDigest(realpathSync(import.meta.filename), join(root, 'install.mjs'))
    if (paths.app) writeFileSync(join(root, paths.app, 'Info.plist'), plist, { flag: 'wx', mode: 0o644 })
    const entries = walk(root)
    const bytes = JSON.stringify({ format, target: options.target, releaseSha256, pythonManifestSha256: pythonPin, entries }) + '\n'
    writeFileSync(join(root, archiveManifest), bytes, { flag: 'wx', mode: 0o644 })
    const stagedArchive = join(scratch, 'distribution.tar.gz')
    // Preserve frozen trusted modes and omit builder identities and timestamps.
    const tar = await import('tar')
    await tar.create({ cwd: root, file: stagedArchive, gzip: true, noMtime: true, strict: true,
      onWriteEntry(entry) {
        const stat = entry.stat
        entry.myuser = ''
        stat.uid = stat.gid = stat.dev = stat.ino = 0
        stat.atime = stat.ctime = undefined
        if (entry.path === paths.resources + 'trusted' || entry.path.startsWith(paths.resources + 'trusted/')) {
          stat.mode = stat.isDirectory() ? 0o500 : 0o400
        }
      },
    }, readdirSync(root).sort())
    const archiveSha256 = fileDigest(stagedArchive)
    linkSync(stagedArchive, output)
    return { archive: output, archiveSha256, manifestSha256: sha(bytes) }
  } finally { unlockAndRemove(scratch) }
}

function defaultDestination() {
  const home = homedir()
  const directory = process.platform === 'win32' ? process.env.APPDATA || join(home, 'AppData', 'Roaming')
    : process.platform === 'darwin' ? join(home, 'Library', 'Application Support')
      : process.env.XDG_DATA_HOME || join(home, '.local', 'share')
  return join(directory, identifier)
}

/**
 * Install a verified archive's release through the publisher's offline installer.
 * @param options - Extracted archive root, authenticated manifest SHA-256 and optional absolute user data directory.
 * @returns The verified, frozen releases/<sha256> path. A failed check cannot publish a new release.
 */
export function installDistribution({ archive, manifestSha256, destination = defaultDestination() }) {
  const source = input(archive, true)
  const manifest = input(join(source, archiveManifest), false)
  const bytes = readFileSync(manifest)
  if (sha(bytes) !== digest(manifestSha256, 'the archive manifest')) throw new Error('Archive manifest pin mismatch')
  const spec = JSON.parse(bytes)
  if (spec.format !== format || spec.target !== process.platform + '-' + process.arch
    || !spec.entries || typeof spec.entries !== 'object' || Array.isArray(spec.entries)) {
    throw new Error('Archive manifest or installation target mismatch')
  }
  const paths = layout(spec.target)
  const releaseDir = digest(spec.releaseSha256, 'the signed release')
  const pythonPin = digest(spec.pythonManifestSha256, 'the Python runtime manifest')
  if (!isAbsolute(destination) || destination.split(/[\\/]/u).includes('..') || contains(source, resolve(destination))) {
    throw new Error('Expected a separate absolute user data directory')
  }
  const store = join(destination, 'releases')
  let ancestor = store
  while (!lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = dirname(ancestor)
  input(ancestor, true)

  const scratch = mkdtempSync(join(realpathSync(tmpdir()), '.gis-install-'))
  try {
    // Work from the measured copy so changing the extracted archive cannot change what gets installed.
    walk(source, scratch, true, spec.entries)
    const resources = join(scratch, paths.resources)
    const release = join(resources, 'releases', releaseDir)
    const tool = join(resources, 'trusted', trustedSigner)
    const pythonSpec = join(resources, pythonManifest)
    if (fileDigest(pythonSpec) !== pythonPin) throw new Error('Python manifest pin mismatch')
    const { interpreter, sha256: pythonHash } = json(pythonSpec)
    if (typeof interpreter !== 'string') throw new Error('Invalid Python interpreter path')
    interpreter.split('/').forEach(safeComponent)
    const python = input(join(resources, 'python', interpreter), false)
    if (fileDigest(python) !== digest(pythonHash, 'the Python interpreter')) throw new Error('Python executable pin mismatch')
    if (process.platform === 'win32') checkWindows(python, [source])
    if (sign(tool, 'verify', release) !== releaseDir) throw new Error('Signed release digest mismatch')
    const closure = checkClosure(release, paths)
    if (closure.nodeVersion !== process.versions.node || closure.nodeAbi !== process.versions.modules) {
      throw new Error('Run the installer with the bundled Node version and ABI')
    }
    if (process.platform === 'win32') checkWindows(python, [join(source, paths.resources, 'trusted')], 'freeze')
    const installed = run(process.execPath, ['--no-global-search-paths', tool, 'install', release, store], dirname(tool), {
      GIS_LAUNCHER_PYTHON: python,
      GIS_LAUNCHER_PYTHON_SHA256: pythonHash,
    })
    if (installed !== join(resolve(store), releaseDir)) throw new Error('Unexpected installed release path')
    return installed
  } finally { unlockAndRemove(scratch) }
}

const help = `Usage:
  node distribute.mjs assemble --target <platform>-<arch> --launcher <native binary>
    --node <native binary> --node-sha256 <build pin> --python <python directory>
    --python-manifest-sha256 <build pin> --trusted <trusted directory> --trusted-sha256 <build pin>
    --release <signed directory> --output <archive.tar.gz> [--build-python <absolute executable>]
  <bundled node> install.mjs install [<extracted archive directory>] --manifest-sha256 <published pin>
    [--destination <absolute user data directory>]

Tauri bundle.active=false. The assembler packages prebuilt target-native executables and
runtimes. Supply a thin Mach-O launcher binary for macOS. The assembler lays out the .app
directory. Native builds, code signing and notarization are separate release operations.
On a Windows build host, select an independent build Python for reparse point checks.

Verify the archive SHA-256 against the publisher's authenticated value before running its Node or installer.
Extract into a clean directory with permissions preserved, for example with tar -xpf <archive.tar.gz>.
On macOS the bundled Node is GIS-Launcher.app/Contents/MacOS/node. Supply the publisher's manifest pin.
The installer defaults to the application's per-user data directory and needs no GIS environment variables.
`

async function main() {
  const [action, ...args] = process.argv.slice(2)
  if (!action || action === '--help' || args.includes('--help')) {
    console.log(help)
    return
  }
  if (action === 'assemble') {
    const options = Object.fromEntries(['target', 'launcher', 'node', 'node-sha256', 'python', 'python-manifest-sha256',
      'trusted', 'trusted-sha256', 'release', 'output', 'build-python'].map(name => [name, { type: 'string' }]))
    const { values } = parseArgs({ args, options })
    console.log(JSON.stringify(await assembleDistribution({
      ...values, nodeSha256: values['node-sha256'], pythonManifestSha256: values['python-manifest-sha256'],
      trustedSha256: values['trusted-sha256'], buildPython: values['build-python'],
    })))
  } else if (action === 'install') {
    const { positionals, values } = parseArgs({ args, allowPositionals: true,
      options: { 'manifest-sha256': { type: 'string' }, destination: { type: 'string' } } })
    if (positionals.length > 1) throw new Error('Expected at most one extracted archive directory')
    console.log(installDistribution({
      archive: positionals[0] ?? import.meta.dirname, manifestSha256: values['manifest-sha256'], destination: values.destination,
    }))
  } else throw new Error('Expected assemble or install. See --help.')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
