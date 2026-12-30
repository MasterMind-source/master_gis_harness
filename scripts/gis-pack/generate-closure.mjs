/** Inventory the physical, target-native runtime before the independent publisher stages it. */
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, posix, relative, sep } from 'node:path'

/** Files staged for launcher probes and host operations, including the Linux Docker GPU fallback. */
export const helpers = [
  'scripts/gis-doctor/matrix.mjs', 'scripts/gis-doctor/capability-spec.json',
  'packages/gis/sandbox-runner/hardware/index.mjs',
  ...['files', 'extension', 'gpu_device', 'runner', 'scratch', 'thread_env'].map(name => 'packages/gis/sandbox-runner/host/' + name + '.py'),
]

const system = '@deepseek-ai/node-addon-system'
const native = system + '-' + process.platform + '-' + process.arch
const packageName = /^(?:@[\w.-]+\/)?[\w-][\w.-]*$/u
const version = /^(\d+)\.(\d+)\.(\d+)(?:-([a-z0-9-]+(?:\.[a-z0-9-]+)*))?(?:\+[a-z0-9-]+(?:\.[a-z0-9-]+)*)?$/iu

/** Check a slash-separated relative path before using it for a staged file.
 * @param name - Relative path.
 */
export function safePath(name) {
  if (name.split('/').some(part => !part || /[\\:<>"|?*\x00-\x1f]|[. ]$/u.test(part)
    || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(part))) throw new Error('Unsafe closure path ' + name)
}

/** Check installed package constraints before traversing an optional subtree.
 * @param pkg - Parsed package manifest.
 * @returns Whether the package accepts this build host.
 */
export function matchesHost(pkg) {
  let matches = true
  for (const [key, value] of [['os', process.platform], ['cpu', process.arch]]) {
    if (pkg[key] === undefined) continue
    const list = Array.isArray(pkg[key]) ? pkg[key] : [pkg[key]]
    if (!list.length || list.some(item => typeof item !== 'string' || !/^!?[\w-]+$/u.test(item))) {
      throw new Error('Invalid package ' + key + ' constraint for ' + pkg.name)
    }
    if (list.includes('!' + value) || (list.some(item => !item.startsWith('!')) && !list.includes(value))) matches = false
  }
  return matches
}

function checkNative(runtime, packages, files) {
  if (process.platform === 'win32') return
  const entries = Object.keys(packages).filter(name => packages[name].name === system)
  if (!entries.length) throw new Error('Missing native entry ' + system)
  const linux = process.platform === 'linux'
  const libc = linux && process.report.getReport().header.glibcVersionRuntime ? 'glibc' : 'musl'
  for (const entry of entries) {
    // Match launcherPath and loadBinding without importing either target module or probing its binary.
    const index = posix.join(posix.dirname(entry), 'lib/index.js')
    if (!files[index] || !files[posix.join(posix.dirname(entry), 'lib/flock.js')]) {
      throw new Error('Missing built native entry ' + entry)
    }
    const require = createRequire(join(runtime, index))
    const manifest = require.resolve(native + '/package.json')
    const name = relative(runtime, manifest).split(sep).join('/')
    if (packages[name]?.name !== native || !('/' + name).endsWith('/node_modules/' + native + '/package.json')) {
      throw new Error('Unresolved target native package ' + native)
    }
    const binaries = linux ? ['landlock-run', libc + '/system.node'] : ['system.node']
    for (const binary of binaries) {
      const path = join(dirname(manifest), 'bin', binary)
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat?.isFile() || !stat.size || (binary === 'landlock-run' && !(stat.mode & 0o111))) {
        throw new Error('Missing or unusable target native binary ' + path)
      }
    }
  }
}

function checkManifest(path, pkg, owner, packages) {
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new Error('Invalid package manifest ' + path)
  const dir = posix.dirname(path)
  const root = path === 'package.json' || /^(?:apps\/[^/]+|packages\/[^/]+\/[^/]+)\/package\.json$/u.test(path)
    || /(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/u.test(path)
  if (root || pkg.version !== undefined) {
    const match = typeof pkg.version === 'string' && version.exec(pkg.version)
    if (!match || match.slice(1, 4).concat(match[4]?.split('.') ?? []).some(id => /^0\d/u.test(id))
      || typeof pkg.name !== 'string' || !packageName.test(pkg.name)) throw new Error('Invalid package coordinates ' + path)
    packages[path] = { name: pkg.name, version: pkg.version }
    owner = dir
  } else if (pkg.name !== undefined && (!owner || owner === '.' || ![pkg.main, pkg.module].some(v => typeof v === 'string' && v))) {
    throw new Error('Invalid nested package entry ' + path)
  }
  if (!matchesHost(pkg)) throw new Error('Package target mismatch ' + path)
  for (const field of [pkg.main, ...(owner !== dir ? [pkg.module] : [])]) {
    if (field === undefined || field === '' || field === false) continue
    if (typeof field !== 'string' || posix.isAbsolute(field)) throw new Error('Invalid package entry ' + path)
    const entry = field.replace(/^\.\//u, '').replace(/\/$/u, '')
    if (owner === dir) safePath(entry)
    else {
      const normalized = posix.join(posix.relative(owner, dir), entry)
      if (normalized === '..' || normalized.startsWith('../')) throw new Error('Escaping nested package entry ' + path)
      safePath(normalized)
    }
  }
  return owner
}

/** Write the unsigned inventory last. The publisher owns the release key and verifies every digest.
 * @param runtime - Newly materialized runtime directory.
 */
export function generateClosure(runtime) {
  const files = Object.create(null)
  const packages = Object.create(null)
  function visit(dir, prefix, owner) {
    const seen = new Set()
    const directories = []
    for (const child of readdirSync(dir).sort()) {
      safePath(child)
      const key = child.normalize('NFC').toLowerCase()
      if (seen.has(key)) throw new Error('Ambiguous closure path ' + prefix + child)
      seen.add(key)
      const path = join(dir, child)
      const stat = lstatSync(path)
      if (stat.isDirectory()) {
        directories.push(child)
        continue
      }
      if (!stat.isFile() || stat.nlink !== 1 || key === 'release-spki.txt') throw new Error('Unsafe closure entry ' + path)
      const bytes = readFileSync(path)
      files[prefix + child] = createHash('sha256').update(bytes).digest('hex')
      if (child === 'package.json') owner = checkManifest(prefix + child, JSON.parse(bytes), owner, packages)
    }
    for (const child of directories) visit(join(dir, child), prefix + child + '/', owner)
  }
  visit(runtime, '', undefined)
  for (const name of [...helpers, 'apps/cli/lib/bin.js', 'packages/core/agent-loop/lib/index.js',
    'packages/gis/launcher-core/lib/cli.js', 'packages/gis/launcher-core/lib/bridge.js', 'packages/bundle/gis-core/cordis.patch.yml']) {
    if (!files[name]) throw new Error('Missing runtime file ' + name)
  }
  checkNative(runtime, packages, files)
  writeFileSync(join(runtime, 'gis-runtime-closure.json'), JSON.stringify({
    format: 'gis-runtime-closure.v1', platform: process.platform, arch: process.arch,
    nodeVersion: process.versions.node, nodeAbi: process.versions.modules, packages, files,
  }) + '\n', { flag: 'wx' })
}
