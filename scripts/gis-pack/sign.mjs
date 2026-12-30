/** Offline release builder. Run the installer and verifier from the independently trusted distribution. */
import { spawnSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, globSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { hostEnv, record } from '../../packages/gis/launcher-core/src/common.ts'
import { publisher } from '../../packages/gis/launcher-core/src/release-pin.ts'
import { installRelease, signingPayload, verifyRelease } from '../../packages/gis/launcher-core/src/release.ts'

const anchor = 'packages/gis/sandbox-runner/hardware/release-spki.txt'
const system = '@deepseek-ai/node-addon-system'
const developer = 'gis-pack-geoai-dev'
const hash = data => createHash('sha256').update(data).digest('hex')
const closure = 'gis-runtime-closure.json'
const helpers = [
  'scripts/gis-doctor/matrix.mjs', 'scripts/gis-doctor/capability-spec.json',
  'packages/gis/sandbox-runner/hardware/index.mjs',
  ...['files', 'extension', 'gpu_device', 'runner', 'scratch', 'thread_env'].map(name => 'packages/gis/sandbox-runner/host/' + name + '.py'),
]

function safePath(name) {
  if (typeof name !== 'string' || name.split('/').some(part => !part || /[\\:<>"|?*\x00-\x1f]|[. ]$/u.test(part)
    || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(part))) throw new Error('Unsafe closure path')
}

// Node lstat exposes junctions but not every Windows reparse tag.
function inspectTree(directory, options) {
  const root = resolve(directory)
  if (directory.split(/[\\/]/u).includes('..') || root !== realpathSync(root) || !lstatSync(root).isDirectory()) {
    throw new Error('Unsafe closure root')
  }
  const python = options['build-python']
  if (python && isAbsolute(python)) {
    const path = relative(root, python)
    if (!isAbsolute(path) && !path.startsWith('..' + sep)) throw new Error('Select a build Python outside the input tree')
  }
  if (process.platform === 'win32') runPython(python, windowsAttributes, root)
  const files = []
  function visit(dir, prefix) {
    const seen = new Set()
    for (const child of readdirSync(dir).sort()) {
      safePath(child)
      const key = child.normalize('NFC').toLowerCase()
      if (seen.has(key)) throw new Error('Ambiguous closure path')
      seen.add(key)
      const file = join(dir, child)
      const stat = lstatSync(file)
      if (stat.isSymbolicLink()) throw new Error('Symlink in closure')
      if (stat.isDirectory()) visit(file, prefix + child + '/')
      else if (stat.isFile() && stat.nlink === 1) files.push(prefix + child)
      else throw new Error('Unsafe closure entry')
    }
  }
  visit(root, '')
  return files
}

function checkTarget(spec, target) {
  if (!['linux', 'darwin', 'win32'].includes(spec.platform) || !['x64', 'arm64'].includes(spec.arch)
    || spec.platform + '-' + spec.arch !== target) throw new Error('Closure platform or architecture mismatch')
}

// The unsigned inventory excludes its own descriptor and the publisher's keys. Only the
// independent tool writes those keys. The signed inventory covers all of them.
function validateClosure(root, spec, paths, target, digest, staged = false) {
  if (spec.format !== 'gis-runtime-closure.v1') throw new Error('Expected a materialized runtime closure')
  checkTarget(spec, target)
  if (spec.nodeVersion !== process.versions.node || spec.nodeAbi !== process.versions.modules) {
    throw new Error('Node version or ABI mismatch')
  }
  const files = record(spec.files)
  const packages = record(spec.packages)
  const names = new Set(paths)
  for (const name of [...Object.keys(files), ...Object.keys(packages)]) safePath(name)
  for (const name of ['package.json', 'apps/cli/package.json', 'packages/core/agent-loop/package.json',
    'packages/gis/launcher-core/package.json', 'packages/gis/bundle-manifest/package.json',
    'packages/bundle/gis-core/package.json', ...helpers, ...Object.keys(files)]) {
    if (!names.has(name)) throw new Error('Missing runtime file ' + name)
  }
  const pending = new Set(Object.keys(packages))
  const anchors = new Set([anchor])
  const subEntries = []
  const suppliedKeys = []
  const nativeEntries = []
  for (const name of paths) {
    if (name === closure) continue
    if (/(?:^|\/)release-spki\.txt$/iu.test(name)) {
      suppliedKeys.push(name)
      continue
    }
    const actual = digest(name)
    if (!Object.hasOwn(files, name) || files[name] !== actual) throw new Error('Runtime digest mismatch ' + name)
    if (name === 'package.json' || name.endsWith('/package.json')) {
      const bytes = readFileSync(join(root, name))
      if (actual !== hash(bytes)) throw new Error('Package changed during validation ' + name)
      const pkg = record(JSON.parse(bytes))
      if (!validatePackage(name, pkg, packages[name], spec)) {
        subEntries.push([name, pkg])
        continue
      }
      pending.delete(name)
      const dir = posix.dirname(name)
      if (pkg.name === '@deepseek-ai/dsh-gis-sandbox-runner' || dir.endsWith('/@deepseek-ai/dsh-gis-sandbox-runner')) {
        anchors.add(posix.join(dir, 'hardware/release-spki.txt'))
      }
      if (pkg.name === '@deepseek-ai/dsh-gis-launcher-core') {
        anchors.add(posix.join(posix.dirname(dir), 'sandbox-runner/hardware/release-spki.txt'))
      }
      if (pkg.name === system) nativeEntries.push(dir)
    }
  }
  if (pending.size || Object.hasOwn(files, closure)) throw new Error('Invalid closure inventory')
  for (const [name, pkg] of subEntries) validateSubEntry(name, pkg, packages)
  for (const name of suppliedKeys) {
    if (!staged || !anchors.has(name) || Object.hasOwn(files, name)) {
      throw new Error('Unexpected publisher key ' + name)
    }
  }
  if (staged) for (const name of anchors) {
    if (!names.has(name) || digest(name) !== hash(publisher + '\n')) throw new Error('Publisher key mismatch ' + name)
  }
  // The POSIX runtime requires the addon independently of payload dependency declarations.
  if (spec.platform !== 'win32') validateNative(root, spec, nativeEntries, target)
  return anchors
}

// Follow the entry's nearest inventoried platform package without consulting the signer's
// node_modules or loading a target addon.
function validateNative(root, spec, entries, target) {
  if (!entries.length) throw new Error('Missing native entry ' + system)
  const native = system + '-' + target
  const linux = spec.platform === 'linux'
  const libc = linux && process.report.getReport().header.glibcVersionRuntime ? 'glibc' : 'musl'
  for (const entry of entries) {
    for (const file of ['lib/index.js', 'lib/flock.js']) {
      if (!spec.files[posix.join(entry, file)]) throw new Error('Missing built native entry ' + entry)
    }
    let dir = posix.join(entry, 'lib')
    let manifest
    for (;;) {
      manifest = posix.join(dir, 'node_modules', native, 'package.json')
      if (spec.packages[manifest] || dir === '.') break
      dir = posix.dirname(dir)
    }
    if (spec.packages[manifest]?.name !== native) throw new Error('Missing target native package ' + native)
    for (const binary of linux ? ['landlock-run', libc + '/system.node'] : ['system.node']) {
      const name = posix.join(posix.dirname(manifest), 'bin', binary)
      const stat = spec.files[name] && lstatSync(join(root, name))
      if (!stat?.size || (binary === 'landlock-run' && !(stat.mode & 0o111))) {
        throw new Error('Missing or unusable target native binary ' + name)
      }
    }
  }
}

function validVersion(value) {
  if (typeof value !== 'string') return false
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([a-z0-9-]+(?:\.[a-z0-9-]+)*))?(?:\+[a-z0-9-]+(?:\.[a-z0-9-]+)*)?$/iu.exec(value)
  if (!match) return false
  const identifiers = match.slice(1, 4).concat(match[4]?.split('.') ?? [])
  return !identifiers.some(id => /^0\d+$/u.test(id))
}

function validatePackage(name, pkg, pin, spec) {
  const root = pkg.version !== undefined || name === 'package.json'
    || /^(?:apps\/[^/]+|packages\/[^/]+\/[^/]+|vendor\/[^/]+|native\/system(?:\/packages\/[^/]+)?|benchmarks|website|python\/sdk-runtime)\/package\.json$/u.test(name)
    || /(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/u.test(name)
  if (root) {
    if (typeof pkg.name !== 'string' || !/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/u.test(pkg.name)
      || !validVersion(pkg.version) || pin?.name !== pkg.name || pin.version !== pkg.version) {
      throw new Error('Package version or name mismatch ' + name)
    }
    validateEntry(name, pkg.main)
  }
  for (const [key, value] of [['os', spec.platform], ['cpu', spec.arch]]) {
    if (pkg[key] === undefined) continue
    const list = Array.isArray(pkg[key]) ? pkg[key] : [pkg[key]]
    if (!list.length || list.some(item => typeof item !== 'string') || list.includes('!' + value)
      || (list.some(item => !item.startsWith('!')) && !list.includes(value))) {
      throw new Error('Package target mismatch ' + name)
    }
  }
  return root
}

function validateEntry(name, field, subpath) {
  if (field === undefined || field === '' || field === false) return
  if (typeof field !== 'string' || posix.isAbsolute(field)) throw new Error('Invalid package entry ' + name)
  const entry = field.replace(/^\.\//u, '').replace(/\/$/u, '')
  if (!subpath) return safePath(entry)
  for (const part of entry.split('/')) {
    if (part !== '..' && part !== '.') safePath(part)
  }
  const normalized = posix.join(subpath, entry)
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')
    || normalized.toLowerCase().split('/').includes('node_modules') || field.includes('%')) {
    throw new Error('Escaping nested package entry ' + name)
  }
  safePath(normalized)
}

const subEntryFields = new Set(['name', 'type', 'sideEffects', 'main', 'module', 'browser', 'exports', 'types', 'typings', 'typesVersions'])

// The nearest pinned ancestor owns a legacy sub-entry. Every pin must independently
// match a versioned manifest, regardless of directory enumeration order.
function validateSubEntry(name, pkg, packages) {
  const dir = posix.dirname(name)
  let owner = posix.dirname(dir)
  while (owner !== '.' && !packages[owner + '/package.json']) owner = posix.dirname(owner)
  const subpath = dir.slice(owner.length + 1)
  if (owner === '.' || subpath.split('/').includes('node_modules') || Object.keys(pkg).some(key => !subEntryFields.has(key))
    || ![undefined, 'module', 'commonjs'].includes(pkg.type)
    || (pkg.sideEffects !== undefined && typeof pkg.sideEffects !== 'boolean')) {
    throw new Error('Invalid nested package entry ' + name)
  }
  if (pkg.name !== undefined) {
    const parent = packages[owner + '/package.json'].name
    const streams = parent === 'web-streams-polyfill' && /^(?:ponyfill(?:\/es(?:6|2018))?|es(?:6|2018))$/u.test(subpath)
    const expected = streams ? 'web-streams-' + (subpath.startsWith('ponyfill') ? '' : 'polyfill-') + subpath.replace('/', '-')
      : parent + '/' + subpath
    if (pkg.name !== expected || ![pkg.main, pkg.module].some(value => typeof value === 'string' && value)) {
      throw new Error('Invalid nested package entry ' + name)
    }
  }
  for (const field of [pkg.main, pkg.module, pkg.types, pkg.typings]) validateEntry(name, field, subpath)
  if (pkg.browser && typeof pkg.browser === 'object') {
    for (const [key, value] of Object.entries(record(pkg.browser))) {
      validateEntry(name, key, subpath)
      validateEntry(name, value, subpath)
    }
  } else validateEntry(name, pkg.browser, subpath)

  // Check both sides of path mappings, including conditional exports and fallback lists.
  function pattern(value) {
    if (typeof value !== 'string' || !value) throw new Error('Invalid package entry ' + name)
    validateEntry(name, value.replaceAll('*', 'wildcard'), subpath)
  }
  function targets(value) {
    if (value === null) return
    if (Array.isArray(value)) return value.forEach(targets)
    if (typeof value !== 'object') return pattern(value)
    for (const [key, target] of Object.entries(value)) {
      if (key !== '.') pattern(key)
      targets(target)
    }
  }
  if (pkg.exports !== undefined) targets(pkg.exports)
  if (pkg.typesVersions !== undefined) {
    for (const mappings of Object.values(record(pkg.typesVersions))) targets(record(mappings))
  }
}

// Public, reproducible test material. Test builds never accept a caller-supplied signing key.
function testKey() {
  const seed = createHash('sha256').update('gis-release-manifest.v2 public dev-test fixture').digest()
  return createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der', type: 'pkcs8' })
}

function runPython(python, script, ...args) {
  if (!python || !isAbsolute(python) || realpathSync(python) !== python || !lstatSync(python).isFile()) {
    throw new Error('Supply --build-python with the canonical absolute path to a trusted Python executable')
  }
  const result = spawnSync(python, ['-I', '-B', '-S', '-c', script + '\nprint("gis-check-ok")', ...args], {
    env: hostEnv(), cwd: import.meta.dirname, encoding: 'utf8', timeout: 60_000, windowsHide: true,
  })
  if (result.error) throw new Error('Could not run build Python', { cause: result.error })
  if (result.status !== 0) throw new Error('Build Python check failed. ' + result.stderr.trim())
  const output = result.stdout.trimEnd()
  if (!output.endsWith('gis-check-ok')) throw new Error('Build Python did not complete the check')
  return output.slice(0, -'gis-check-ok'.length)
}

const windowsAttributes = `
import ctypes, os, sys
from ctypes import wintypes
attributes = ctypes.WinDLL('kernel32').GetFileAttributesW
attributes.argtypes = [wintypes.LPCWSTR]
attributes.restype = wintypes.DWORD
pending = [sys.argv[1]]
while pending:
    path = pending.pop()
    flags = attributes(path)
    if flags == 0xffffffff or flags & 0x400:
        sys.exit('Unreadable entry or reparse point in closure')
    if flags & 0x10:
        pending.extend(os.path.join(path, name) for name in os.listdir(path))
`

// python-manifest <python-root> <relative-executable> --build-python <absolute-executable> runs on the
// target build host. verify-python <python-root> <sha256> [--target <platform>-<arch>] reads only target bytes.
// The printed SHA-256 pins the exact sibling python-runtime.json bytes independently of launcher.json.
function pythonRuntime(root, argument, options, verify) {
  const paths = inspectTree(root, options)
  const manifest = join(dirname(resolve(root)), 'python-runtime.json')
  let spec
  if (verify) {
    if (!lstatSync(manifest).isFile()) throw new Error('Unsafe Python runtime manifest')
    const bytes = readFileSync(manifest)
    if (hash(bytes) !== argument) throw new Error('Python manifest pin mismatch')
    spec = JSON.parse(bytes)
  } else {
    const python = options['build-python']
    const info = JSON.parse(runPython(python, `
import ctypes, json, platform, sqlite3, sys
machine = {'x86_64': 'x64', 'amd64': 'x64', 'aarch64': 'arm64', 'arm64': 'arm64'}[platform.machine().lower()]
print(json.dumps(dict(platform=sys.platform, arch=machine, version=platform.python_version())))
`))
    spec = { format: 'gis-python-runtime.v1', ...info, interpreter: argument, sha256: hash(readFileSync(python)) }
  }
  checkTarget(spec, options.target)
  safePath(spec.interpreter)
  const version = /^3\.(1[3-9]|[2-9]\d)\.(?:0|[1-9]\d*)$/u.exec(spec.version)
  if (spec.format !== 'gis-python-runtime.v1' || typeof spec.version !== 'string' || !version) {
    throw new Error('Expected Python 3.13 or newer')
  }
  const files = Object.create(null)
  for (const name of paths) files[name] = hash(readFileSync(join(root, name)))
  if (!Object.hasOwn(files, spec.interpreter) || files[spec.interpreter] !== spec.sha256) {
    throw new Error('Python interpreter missing or digest mismatch')
  }
  const minor = version[1]
  const win = spec.platform === 'win32'
  if (win ? !spec.interpreter.toLowerCase().endsWith('.exe')
    : process.platform !== 'win32' && !(lstatSync(join(root, spec.interpreter)).mode & 0o111)) {
    throw new Error('Python interpreter is not executable')
  }
  const libraries = win ? ['Lib'] : ['lib', 'lib64'].map(dir => dir + '/python3.' + minor)
  const modules = ['encodings', 'ctypes', 'sqlite3']
  if (!libraries.some(dir => modules.every(name => Object.hasOwn(files, dir + '/' + name + '/__init__.py')))
    && !(win && Object.hasOwn(files, 'python3' + minor + '.zip'))) {
    throw new Error('Missing Python standard library')
  }
  if (verify) {
    const expected = record(spec.files)
    if (spec.fileCount !== paths.length || Object.keys(expected).length !== paths.length
      || paths.some(name => expected[name] !== files[name])) throw new Error('Python closure digest mismatch')
    return argument
  }
  const bytes = JSON.stringify({ ...spec, fileCount: paths.length, files }) + '\n'
  writeFileSync(manifest, bytes, { flag: 'wx', mode: 0o400 })
  return hash(bytes)
}

function seal(root, key, domain, options) {
  const paths = inspectTree(root, options)
  const der = createPublicKey(key).export({ type: 'spki', format: 'der' })
  const data = signingPayload(root, domain)
  const { keyId, files } = JSON.parse(data)
  if (key.asymmetricKeyType !== 'ed25519' || hash(der) !== keyId) throw new Error('SIGNATURE_INVALID')
  if (Object.values(files).some(value => value.startsWith('link:'))) throw new Error('UNSAFE_RELEASE')
  const runtime = join(root, 'runtime')
  const digest = name => files['runtime/' + name]?.replace(/^x:/u, '')
  const descriptor = readFileSync(join(runtime, closure))
  if (hash(descriptor) !== digest(closure) || paths.length !== Object.keys(files).length) throw new Error('Closure changed')
  const spec = record(JSON.parse(descriptor))
  const materialized = domain === 'release' || spec.format !== 'gis-checkout.v1' || Object.keys(spec).length !== 1
  if (materialized) {
    const names = paths.filter(name => name.startsWith('runtime/')).map(name => name.slice(8))
    validateClosure(runtime, spec, names, options.target, digest, true)
    checkDeveloper(runtime, names, Object.hasOwn(files, 'balanced/' + developer + '.dspack'))
  }
  if (materialized || options['check-runtime']) {
    runPython(options['build-python'], `
import sys
from pathlib import Path
from tarfile import TarError
sys.path.insert(0, sys.argv[1])
from business import check_staged_runtime
try:
    check_staged_runtime(Path(sys.argv[2]))
except (ValueError, KeyError, TypeError, OSError, TarError) as error:
    sys.exit(str(error))
`, import.meta.dirname, resolve(root))
  }
  const file = join(root, 'gis-release-manifest.v2.json')
  writeFileSync(file, data, { flag: 'wx' })
  writeFileSync(file + '.sig', sign(null, data, key), { flag: 'wx' })
}

function checkDeveloper(root, paths, selected) {
  const runner = 'scripts/gis-authoring/runner.bundle.mjs'
  const devOnly = ['scripts/gis-authoring/', 'skills/skill-geoai-', 'packages/bundle/gis-dev-authoring/',
    'packages/gis/agent-plugin-creation/', 'packages/gis/geoai-lab/',
    'node_modules/@deepseek-ai/dsh-gis-agent-plugin-creation/', 'node_modules/@deepseek-ai/dsh-gis-geoai-lab/']
  if (selected ? !paths.includes(runner) || !lstatSync(join(root, runner)).size
    : paths.some(name => devOnly.some(prefix => name.startsWith(prefix)))) {
    throw new Error('Developer closure must match --include-dev and the selected pack')
  }
}

// stage <runtime> <balanced> <output> --materialized [--target <platform>-<arch>] copies an already
// deployed tree. Checkout selection remains available for local dev-test fixtures only.
function stage(checkout, balanced, destination, options) {
  const includeDeveloper = options['include-dev']
  const paths = options.materialized && inspectTree(checkout, options)
  if (paths) inspectTree(balanced, options)
  const root = realpathSync(checkout)
  const runtime = join(destination, 'runtime')
  const runner = join(root, 'scripts/gis-authoring/runner.bundle.mjs')
  const sourceIndex = join(balanced, 'sha256.json')
  if (!lstatSync(sourceIndex).isFile()) throw new Error('UNSAFE_RELEASE')
  const indexBytes = readFileSync(sourceIndex)
  const packs = JSON.parse(indexBytes)
  const developerSelected = includeDeveloper && Object.hasOwn(packs, developer)
  let anchors = [anchor]
  if (paths) {
    const spec = JSON.parse(readFileSync(join(root, closure)))
    anchors = validateClosure(root, spec, paths, options.target, name => hash(readFileSync(join(root, name))))
    checkDeveloper(root, paths, developerSelected)
  } else if (developerSelected) {
    const artifact = lstatSync(runner, { throwIfNoEntry: false })
    if (!artifact?.isFile() || !artifact.size || realpathSync(runner) !== runner) {
      throw new Error('Missing or unsafe runner.bundle.mjs. Run pnpm run build before staging the developer pack.')
    }
  }
  mkdirSync(destination, { mode: 0o700 })
  mkdirSync(join(destination, 'balanced'))
  for (const name of readdirSync(balanced)) {
    if (name === 'sha256.json') continue
    if (!/^gis-pack-[a-z0-9-]+\.dspack$/u.test(name)) throw new Error('UNSAFE_RELEASE')
    if (!lstatSync(join(balanced, name)).isFile()) throw new Error('UNSAFE_RELEASE')
    if (!includeDeveloper && name === developer + '.dspack') continue
    copyFileSync(join(balanced, name), join(destination, 'balanced', name))
  }
  const index = join(destination, 'balanced/sha256.json')
  if (!includeDeveloper && Object.hasOwn(packs, developer)) {
    delete packs[developer]
    writeFileSync(index, JSON.stringify(packs, Object.keys(packs).sort()) + '\n')
  } else writeFileSync(index, indexBytes)
  if (paths) {
    for (const name of paths) {
      const file = join(runtime, name)
      mkdirSync(dirname(file), { recursive: true })
      copyFileSync(join(root, name), file)
    }
  } else {
    stageCheckout(root, runtime, packs, developerSelected, runner)
    writeFileSync(join(runtime, closure), JSON.stringify({ format: 'gis-checkout.v1' }) + '\n', { flag: 'wx' })
  }
  for (const name of anchors) {
    mkdirSync(dirname(join(runtime, name)), { recursive: true })
    writeFileSync(join(runtime, name), publisher + '\n', paths ? { flag: 'wx' } : undefined)
  }
}

function stageCheckout(root, runtime, packs, developerSelected, runner) {
  const selected = new Set()
  for (const file of globSync('packages/gis/bundle-manifest/packs/*.pack.json', { cwd: root })) {
    const pack = JSON.parse(readFileSync(join(root, file)))
    if (!Object.hasOwn(packs, pack.id)) continue
    for (const id of [...pack.plugins ?? [], ...pack.deferred ?? [], ...pack.supportPackages ?? [], ...pack.mcpConnectors ?? []])
      selected.add(id)
  }
  const developerPackages = new Set(['gis-agent-plugin-creation', 'gis-geoai-lab'])
  function allowed(name) {
    const id = name?.replace(/^@deepseek-ai\/dsh-/u, '')
    return !developerPackages.has(id) || (developerSelected && selected.has(id))
  }
  function local(path) {
    if (!path.startsWith(root + sep)) throw new Error('Dependency outside the build tree')
    return join(runtime, relative(root, path))
  }
  function include(path) {
    if (!developerSelected && path.startsWith(join(root, 'skills', 'skill-geoai-'))) return
    const stat = lstatSync(path)
    if (stat.isDirectory()) {
      for (const child of readdirSync(path)) {
        if (!['node_modules', '__pycache__', '.git'].includes(child) && !child.endsWith('.tsbuildinfo')) include(join(path, child))
      }
    } else {
      if (!stat.isFile() || realpathSync(path) !== path) throw new Error('UNSAFE_RELEASE')
      const file = local(path)
      mkdirSync(dirname(file), { recursive: true })
      copyFileSync(path, file)
    }
  }
  // tsdown emits static sibling imports and re-exports on individual lines.
  // Read only validated staged bytes and follow only plain sibling module names.
  const modules = new Set()
  function includeModule(path) {
    if (modules.has(path)) return
    modules.add(path)
    include(path)
    const source = readFileSync(local(path), 'utf8')
    const sibling = /^(?:import|export)\s+(?:[^'"\n]*?\sfrom\s+)?['"]\.\/([\w.-]+\.[cm]?js)['"]/gmu
    for (const [, name] of source.matchAll(sibling)) includeModule(join(dirname(path), name))
  }
  const seen = new Set()
  function dependency(pkg, name, optional, spec) {
    if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/u.test(name)) throw new Error('Invalid package name')
    // Materialized workspace links must share app-boot's root Include map and filesystem class identity.
    const shared = name.startsWith('@deepseek-ai/') && typeof spec === 'string' && spec.startsWith('workspace:')
      && existsSync(join(root, 'node_modules', name, 'package.json'))
    for (let dir = shared ? root : pkg; ; dir = dirname(dir)) {
      const candidate = join(dir, 'node_modules', name)
      if (existsSync(join(candidate, 'package.json'))) {
        if (realpathSync(candidate) !== candidate) throw new Error('Linked dependency. Supply a --materialized closure')
        collect(candidate)
        return
      }
      if (dir === root) break
    }
    if (!optional) throw new Error('Missing runtime dependency ' + name + ' in ' + relative(root, pkg))
  }
  function collect(pkg) {
    if (seen.has(pkg)) return
    seen.add(pkg)
    const metadata = JSON.parse(readFileSync(join(pkg, 'package.json')))
    if (relative(root, pkg).startsWith('node_modules' + sep)) include(pkg)
    else {
      include(join(pkg, 'package.json'))
      const declared = pkg.startsWith(join(root, 'packages/gis') + sep) && metadata.files?.some(p => p.startsWith('lib/'))
      const files = metadata.files ?? []
      const excludes = files.filter(pattern => pattern.startsWith('!')).map(pattern => pattern.slice(1))
      const patterns = files.filter(pattern => !pattern.startsWith('!') && (declared || !/^\.?\/?lib(?:\/|$)/u.test(pattern)))
      if (!declared && existsSync(join(pkg, 'lib'))) include(join(pkg, 'lib'))
      const entries = new Set(Object.values(metadata.exports ?? {}).map(value =>
        typeof value === 'string' ? value : value?.default))
      for (const path of globSync(patterns, { cwd: pkg, exclude: excludes })) {
        const file = path.split(sep).join('/')
        if (declared && /^lib\/[^/]+\.[cm]?js$/u.test(file)) {
          if (files.includes(file) || metadata.main === file || entries.has('./' + file)) includeModule(join(pkg, path))
        } else include(join(pkg, path))
      }
    }
    const deps = { ...metadata.peerDependencies, ...metadata.dependencies, ...metadata.optionalDependencies }
    // The general CLI lists every profile. This installed launcher only runs gis-core.
    if (!developerSelected && pkg === join(root, 'apps/cli')) delete deps['@deepseek-ai/dsh-gis-dev-authoring']
    if (pkg === join(root, 'packages/gis/bundle-manifest')) deps['js-yaml'] = '*'
    for (const name of Object.keys(deps)) {
      const optional = metadata.optionalDependencies?.[name] || metadata.peerDependenciesMeta?.[name]?.optional
      if (optional && !metadata.dependencies?.[name] && name.startsWith('@deepseek-ai/dsh-gis-')
        && !selected.has(name.slice('@deepseek-ai/dsh-'.length))) continue
      if (!allowed(name)) throw new Error('Unselected developer dependency ' + name)
      dependency(pkg, name, optional, deps[name])
    }
  }
  for (const path of ['package.json', 'scripts/gis-pack/business.py', 'scripts/gis-pack/probe.py',
    'packages/gis/bundle-manifest/compile.mjs', 'packages/gis/bundle-manifest/packs.mjs',
    'packages/gis/bundle-manifest/profiles.json', 'packages/gis/bundle-manifest/packs',
    'packages/gis/plugin-catalog/src/catalog.generated.ts', 'packages/gis/plugin-catalog/v8-extensions.json',
    'skills']) include(join(root, path))
  if (existsSync(join(root, 'lib'))) include(join(root, 'lib'))
  for (const path of ['apps/cli', 'packages/core/agent-loop', 'packages/bundle/gis-core', 'packages/gis/launcher-core',
    'packages/gis/bundle-manifest']) collect(join(root, path))
  for (const file of globSync('packages/{gis,mcp,preset}/*/package.json', { cwd: root })) {
    const metadata = JSON.parse(readFileSync(join(root, file)))
    const ids = [metadata.name?.replace(/^@deepseek-ai\/dsh-/u, ''), metadata.dshGis?.id,
      ...Object.keys(metadata.dshGisExtensions ?? {})]
    if (allowed(metadata.name) && ids.some(id => selected.has(id))) collect(join(root, dirname(file)))
  }
  if (developerSelected) {
    collect(join(root, 'packages/bundle/gis-dev-authoring'))
    for (const path of [
      'scripts/gis-authoring/trial.mjs', 'scripts/gis-authoring/scaffold.mjs',
      'scripts/gis-authoring/inspect.mjs', 'scripts/gis-authoring/probe.mjs', 'scripts/gis-skills/check-skills.mjs',
      'scripts/gis-skills/profiles.mjs', 'scripts/gis-pack/tasks.mjs',
    ]) include(join(root, path))
    for (const name of ['zod', 'js-yaml', 'typescript']) dependency(root, name, false)
    include(runner)
  }
}

async function bundleBroker(destination) {
  // The distributed signer has no build dependencies. Only trusted build creation compiles the broker.
  const { Rolldown } = await import('tsdown')
  const path = 'packages/gis/sandbox-runner'
  const bundle = await Rolldown.rolldown({
    input: fileURLToPath(new URL('../../' + path + '/src/resource-broker.ts', import.meta.url)),
    platform: 'node',
    tsconfig: false,
    external: isBuiltin,
  })
  try {
    const { output } = await bundle.generate({ format: 'esm', codeSplitting: false })
    const [chunk] = output
    if (output.length !== 1 || chunk.type !== 'chunk'
      || [...chunk.imports, ...chunk.dynamicImports].some(id => !isBuiltin(id))) {
      throw new Error('Expected a standalone launcher resource broker module')
    }
    const lib = join(destination, path, 'lib')
    mkdirSync(lib, { recursive: true })
    writeFileSync(join(lib, 'resource-broker.mjs'), chunk.code)
  } finally {
    await bundle.close()
  }
}

// Build the trusted launcher from this tool's own sources. A new publisher key is created offline,
// never imported from the payload, caller policy or the local extension store.
function populate(destination, privateFile) {
  const src = new URL('../../packages/gis/launcher-core/src/', import.meta.url)
  let spki = publisher
  const target = join(destination, 'packages/gis/launcher-core/src')
  const signer = join(destination, 'scripts/gis-pack')
  mkdirSync(signer, { recursive: true })
  mkdirSync(target, { recursive: true })
  const pkg = join(destination, 'node_modules/@deepseek-ai/dsh-gis-sandbox-runner')
  mkdirSync(pkg, { recursive: true })
  // The desktop v1 verifier still pins this entry. Self-reference resolves hardware and its sibling host scripts in place.
  const hardware = 'packages/gis/sandbox-runner/hardware/index.mjs'
  writeFileSync(join(pkg, 'hardware.mjs'), `export * from '../../../${hardware}'\n`)
  writeFileSync(join(destination, 'package.json'), JSON.stringify({
    type: 'module', name: '@deepseek-ai/dsh-gis-sandbox-runner', exports: { './hardware': './' + hardware },
  }) + '\n')
  for (const name of readdirSync(src).filter(name => name.endsWith('.ts'))) {
    const file = !privateFile && name === 'index.ts' ? 'test-launcher.ts' : name
    copyFileSync(new URL(name, src), join(target, file))
  }
  if (privateFile) {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const der = publicKey.export({ type: 'spki', format: 'der' })
    const parent = realpathSync(dirname(privateFile))
    const trusted = realpathSync(destination)
    if (parent === trusted || parent.startsWith(trusted + sep)) throw new Error('Separate key storage required')
    writeFileSync(privateFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 })
    spki = der.toString('base64')
  } else {
    writeFileSync(join(target, 'index.ts'), "export { testLauncher as launcher } from './test-launcher.ts'\n")
  }
  mkdirSync(dirname(join(destination, anchor)), { recursive: true })
  writeFileSync(join(destination, anchor), spki + '\n')
  copyFileSync(new URL(import.meta.url), join(signer, 'sign.mjs'))
  for (const name of ['business.py', 'probe.py']) copyFileSync(new URL(name, import.meta.url), join(signer, name))
  for (const path of ['packages/gis/bundle-manifest/profiles.json', ...helpers]) {
    mkdirSync(dirname(join(destination, path)), { recursive: true })
    copyFileSync(new URL('../../' + path, import.meta.url), join(destination, path))
  }
}

// Publish the key and all trusted entry files as one frozen generation. Pin the printed digest in the desktop build.
async function build(destination, privateFile) {
  const output = resolve(destination)
  if (existsSync(output)) throw new Error('Trusted build already exists')
  const stage = mkdtempSync(join(dirname(output), '.launcher-'))
  const directories = []
  try {
    await bundleBroker(stage)
    populate(stage, privateFile)
    const files = {}
    function inventory(dir) {
      directories.push(dir)
      for (const name of readdirSync(dir).sort()) {
        const path = join(dir, name)
        if (lstatSync(path).isDirectory()) inventory(path)
        else {
          files[relative(stage, path).split(sep).join('/')] = hash(readFileSync(path))
          chmodSync(path, 0o400)
        }
      }
    }
    inventory(stage)
    const descriptor = JSON.stringify({ format: 'gis-launcher.v1', domain: privateFile ? 'release' : 'dev-test', files }) + '\n'
    if (Buffer.byteLength(descriptor) >= 64 * 1024) throw new Error('Launcher manifest exceeds desktop limit')
    const seal = join(stage, 'launcher.json')
    writeFileSync(seal, descriptor, { flag: 'wx' })
    chmodSync(seal, 0o400)
    for (const dir of directories.reverse()) chmodSync(dir, 0o500)
    renameSync(stage, output)
    console.log(hash(descriptor))
  } catch (error) {
    if (existsSync(stage)) {
      for (const dir of directories) chmodSync(dir, 0o700)
      rmSync(stage, { recursive: true })
    }
    throw error
  }
}

const [action, ...args] = process.argv.slice(2)
const { positionals, values: options } = parseArgs({ args, allowPositionals: true, options: {
  ...(['stage', 'sign', 'test-sign', 'python-manifest', 'verify-python'].includes(action) && {
    'build-python': { type: 'string' }, target: { type: 'string', default: process.platform + '-' + process.arch },
  }),
  ...(action === 'stage' && { materialized: { type: 'boolean' }, 'include-dev': { type: 'boolean', default: false } }),
  ...(['sign', 'test-sign'].includes(action) && { 'check-runtime': { type: 'boolean' } }),
} })
const [directory, arg, out, ...extra] = positionals
if (!directory || extra.length) throw new Error('Expected a release directory and action-specific arguments')
if (action === 'stage' && arg && out) stage(directory, arg, resolve(out), options)
else if ((action === 'python-manifest' || action === 'verify-python') && arg && !out) {
  console.log(pythonRuntime(directory, arg, options, action === 'verify-python'))
} else if (action === 'test-build' && !arg) await build(directory)
else if (action === 'release-build' && arg && !out) await build(directory, arg)
else if (action === 'sign' && arg && !out) {
  const key = realpathSync(arg)
  if (key.startsWith(realpathSync(directory) + sep)) throw new Error('UNSAFE_RELEASE')
  seal(directory, createPrivateKey(readFileSync(key)), 'release', options)
} else if (action === 'test-sign' && !arg) seal(directory, testKey(), 'dev-test', options)
else if ((action === 'verify' || action === 'test-verify') && !arg) {
  console.log(verifyRelease(directory, action === 'verify' ? 'release' : 'dev-test'))
} else if ((action === 'install' || action === 'test-install') && arg && !out) {
  console.log(installRelease(directory, arg, action === 'install' ? 'release' : 'dev-test'))
} else throw new Error('Invalid action or arguments. Trust roots cannot be supplied on the command line.')
