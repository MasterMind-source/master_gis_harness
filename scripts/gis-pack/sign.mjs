/** Offline release builder. Run the installer and verifier from the independently trusted distribution. */
import { spawnSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, globSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { hostEnv } from '../../packages/gis/launcher-core/src/common.ts'
import { publisher } from '../../packages/gis/launcher-core/src/release-pin.ts'
import { installRelease, signingPayload, verifyRelease } from '../../packages/gis/launcher-core/src/release.ts'

const anchor = 'packages/gis/sandbox-runner/hardware/release-spki.txt'
const developer = 'gis-pack-geoai-dev'
const hash = data => createHash('sha256').update(data).digest('hex')

// Public, reproducible test material. Test builds never accept a caller-supplied signing key.
function testKey() {
  const seed = createHash('sha256').update('gis-release-manifest.v2 public dev-test fixture').digest()
  return createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der', type: 'pkcs8' })
}

function seal(root, key, domain, checkRuntime) {
  const der = createPublicKey(key).export({ type: 'spki', format: 'der' })
  const data = signingPayload(root, domain)
  if (key.asymmetricKeyType !== 'ed25519' || createHash('sha256').update(der).digest('hex') !== JSON.parse(data).keyId) {
    throw new Error('SIGNATURE_INVALID')
  }
  if (checkRuntime) {
    const result = spawnSync(process.platform === 'win32' ? 'python.exe' : 'python3', ['-I', '-B', '-S', '-c', `
import sys
from pathlib import Path
from tarfile import TarError
sys.path.insert(0, sys.argv[1])
from business import check_staged_runtime
try:
    check_staged_runtime(Path(sys.argv[2]))
except (ValueError, KeyError, TypeError, OSError, TarError) as error:
    sys.exit(str(error))
`, import.meta.dirname, resolve(root)], {
      env: hostEnv(), cwd: import.meta.dirname, encoding: 'utf8', timeout: 60_000, windowsHide: true,
    })
    if (result.error) throw new Error('Could not run the staged runtime check', { cause: result.error })
    if (result.status !== 0) throw new Error('Staged runtime check failed. ' + result.stderr.trim())
  }
  const file = join(root, 'gis-release-manifest.v2.json')
  writeFileSync(file, data, { flag: 'wx' })
  writeFileSync(file + '.sig', sign(null, data, key), { flag: 'wx' })
}

// Resolve package metadata without importing the checkout. Recreate only production dependency links.
function stage(checkout, balanced, destination, includeDeveloper) {
  const root = realpathSync(checkout)
  const runtime = join(destination, 'runtime')
  const runner = join(root, 'scripts/gis-authoring/runner.bundle.mjs')
  const sourceIndex = join(balanced, 'sha256.json')
  if (!lstatSync(sourceIndex).isFile()) throw new Error('UNSAFE_RELEASE')
  const indexBytes = readFileSync(sourceIndex)
  const packs = JSON.parse(indexBytes)
  const developerSelected = includeDeveloper && Object.hasOwn(packs, developer)
  if (developerSelected) {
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
  const virtualStore = join(root, 'node_modules/.pnpm')
  const links = new Map()
  function dependency(pkg, name, optional) {
    if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/u.test(name)) throw new Error('Invalid package name')
    for (let dir = pkg; ; dir = dirname(dir)) {
      const candidate = join(dir, 'node_modules', name)
      if (existsSync(join(candidate, 'package.json'))) {
        const target = realpathSync(candidate)
        const actual = local(target)
        const link = candidate.startsWith(virtualStore + sep) ? candidate : join(pkg, 'node_modules', name)
        links.set(local(link), actual)
        // Shared loaders resolve the caller's optional packages through pnpm's private hoist.
        // Preserve only the version pnpm exposed there and only if it belongs to this closure.
        const hoisted = join(virtualStore, 'node_modules', name)
        if (existsSync(hoisted) && realpathSync(hoisted) === target) links.set(local(hoisted), actual)
        collect(target)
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
      dependency(pkg, name, optional)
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
  for (const file of globSync(['packages/gis/*/package.json', 'packages/mcp/*/package.json'], { cwd: root })) {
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
  mkdirSync(dirname(join(runtime, anchor)), { recursive: true })
  writeFileSync(join(runtime, anchor), publisher + '\n')
  for (const [link, actual] of links) {
    if (link === actual) continue
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(relative(dirname(link), actual), link, 'dir')
  }
}

// Build the trusted launcher from this tool's own sources. A new publisher key is created offline,
// never imported from the payload, caller policy or the local extension store.
function populate(destination, privateFile) {
  const src = new URL('../../packages/gis/launcher-core/src/', import.meta.url)
  const hardware = new URL('../../packages/gis/sandbox-runner/hardware/index.mjs', import.meta.url)
  let spki = publisher
  const target = join(destination, 'packages/gis/launcher-core/src')
  const signer = join(destination, 'scripts/gis-pack')
  mkdirSync(signer, { recursive: true })
  mkdirSync(target, { recursive: true })
  const pkg = join(destination, 'node_modules/@deepseek-ai/dsh-gis-sandbox-runner')
  mkdirSync(pkg, { recursive: true })
  copyFileSync(hardware, join(pkg, 'hardware.mjs'))
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ type: 'module', exports: { './hardware': './hardware.mjs' } }))
  writeFileSync(join(destination, 'package.json'), '{"type":"module"}\n')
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
  const profiles = 'packages/gis/bundle-manifest/profiles.json'
  mkdirSync(dirname(join(destination, profiles)), { recursive: true })
  copyFileSync(new URL('../../' + profiles, import.meta.url), join(destination, profiles))
}

// Publish the key and all trusted entry files as one frozen generation. Pin the printed digest in the desktop build.
function build(destination, privateFile) {
  const output = resolve(destination)
  if (existsSync(output)) throw new Error('Trusted build already exists')
  const stage = mkdtempSync(join(dirname(output), '.launcher-'))
  const directories = []
  try {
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
const checkRuntime = (action === 'sign' || action === 'test-sign') && args.at(-1) === '--check-runtime'
if (checkRuntime) args.pop()
const [directory, arg, out, ...extra] = args
const includeDeveloper = action === 'stage' && extra.length === 1 && extra[0] === '--include-dev'
if (!directory || (extra.length && !includeDeveloper)) throw new Error('Expected a release directory and action-specific arguments')
if (action === 'stage' && arg && out) stage(directory, arg, resolve(out), includeDeveloper)
else if (action === 'test-build' && !arg) build(directory)
else if (action === 'release-build' && arg && !out) build(directory, arg)
else if (action === 'sign' && arg && !out) {
  const key = realpathSync(arg)
  if (key.startsWith(realpathSync(directory) + sep)) throw new Error('UNSAFE_RELEASE')
  seal(directory, createPrivateKey(readFileSync(key)), 'release', checkRuntime)
} else if (action === 'test-sign' && !arg) seal(directory, testKey(), 'dev-test', checkRuntime)
else if ((action === 'verify' || action === 'test-verify') && !arg) {
  console.log(verifyRelease(directory, action === 'verify' ? 'release' : 'dev-test'))
} else if ((action === 'install' || action === 'test-install') && arg && !out) {
  console.log(installRelease(directory, arg, action === 'install' ? 'release' : 'dev-test'))
} else throw new Error('Invalid action or arguments. Trust roots cannot be supplied on the command line.')
