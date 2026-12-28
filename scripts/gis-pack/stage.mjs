/** stage.mjs <checkout> <balanced> <output> [--materialized] [--include-dev] [--target platform-arch]
 * The materialized output supplies runtime/ and balanced/ to the trusted sign.mjs stage --materialized.
 */
import { createHash } from 'node:crypto'
import { existsSync, globSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { generateClosure, helpers, matchesHost, safePath } from './generate-closure.mjs'

const developer = 'gis-pack-geoai-dev'
const system = '@deepseek-ai/node-addon-system'
const host = process.platform + '-' + process.arch
const slash = path => path.split(sep).join('/')

function regular(path, checkout = false) {
  const stat = lstatSync(path)
  if (!stat.isFile() || (!checkout && stat.nlink !== 1) || realpathSync(path) !== path) throw new Error('Unsafe source file ' + path)
  return stat
}

function json(path, checkout = false) {
  regular(path, checkout)
  const data = JSON.parse(readFileSync(path))
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid manifest ' + path)
  return data
}

function archives(source, destination, includeDev) {
  const packs = json(join(source, 'sha256.json'))
  const pending = new Set(Object.keys(packs))
  mkdirSync(destination)
  for (const file of readdirSync(source).sort()) {
    if (file === 'sha256.json') continue
    const id = basename(file, '.dspack')
    if (!/^gis-pack-[a-z0-9-]+\.dspack$/u.test(file) || !pending.delete(id)) throw new Error('Unexpected pack ' + file)
    const path = join(source, file)
    regular(path)
    if (id === developer && !includeDev) {
      delete packs[id]
      continue
    }
    const bytes = readFileSync(path)
    if (createHash('sha256').update(bytes).digest('hex') !== packs[id]) throw new Error('Pack digest mismatch ' + file)
    writeFileSync(join(destination, file), bytes, { flag: 'wx' })
  }
  if (pending.size || !Object.keys(packs).length) throw new Error('Incomplete pack index')
  writeFileSync(join(destination, 'sha256.json'), JSON.stringify(packs, Object.keys(packs).sort()) + '\n', { flag: 'wx' })
  return packs
}

function materialize(root, runtime, packs) {
  const dev = Object.hasOwn(packs, developer)
  const selected = new Set()
  for (const file of globSync('packages/gis/bundle-manifest/packs/*.pack.json', { cwd: root })) {
    const pack = json(join(root, file), true)
    if (!Object.hasOwn(packs, pack.id)) continue
    for (const id of [...pack.plugins ?? [], ...pack.deferred ?? [], ...pack.supportPackages ?? [], ...pack.mcpConnectors ?? []]) {
      selected.add(id)
    }
  }
  const allowed = id => !['gis-agent-plugin-creation', 'gis-geoai-lab'].includes(id) || (dev && selected.has(id))
  const copied = new Map()
  function include(path, out) {
    if (!path.startsWith(root + sep) || !out.startsWith(runtime + sep)) throw new Error('Path outside build tree')
    safePath(slash(relative(runtime, out)))
    if (!dev && out.startsWith(join(runtime, 'skills/skill-geoai-'))) return
    // No checkout copy, including a hoisted sandbox runner, may choose the publisher.
    if (basename(out) === 'release-spki.txt') {
      regular(path, true)
      return
    }
    if (copied.has(out)) {
      if (copied.get(out) !== path) throw new Error('Conflicting runtime file ' + out)
      return
    }
    copied.set(out, path)
    if (lstatSync(path).isDirectory()) {
      if (realpathSync(path) !== path) throw new Error('Unsafe source directory ' + path)
      for (const child of readdirSync(path).sort()) {
        if (!['node_modules', '__pycache__', '.git'].includes(child) && !child.endsWith('.tsbuildinfo')) {
          include(join(path, child), join(out, child))
        }
      }
    } else {
      // pnpm may hardlink checkout files. Each output gets a new inode before inventory.
      const stat = regular(path, true)
      mkdirSync(dirname(out), { recursive: true })
      writeFileSync(out, readFileSync(path), { flag: 'wx', mode: stat.mode & 0o111 ? 0o700 : 0o600 })
    }
  }
  function local(name) {
    include(join(root, name), join(runtime, name))
  }

  // Select published workspace files. Only the entry modules and their static siblings own GIS bundle chunks.
  function workspace(path, out, pkg) {
    include(join(path, 'package.json'), join(out, 'package.json'))
    const files = pkg.files ?? []
    if (!Array.isArray(files) || files.some(file => typeof file !== 'string' || /\.\.|[\\:]/u.test(file)
      || /^!?\//u.test(file))) throw new Error('Unsafe package files in ' + path)
    const declared = path.startsWith(join(root, 'packages/gis') + sep) && files.some(p => p.startsWith('lib/'))
    const excludes = files.filter(p => p.startsWith('!')).map(p => p.slice(1))
    const patterns = files.filter(p => !p.startsWith('!') && (declared || !/^\.?\/?lib(?:\/|$)/u.test(p)))
    if (!declared && existsSync(join(path, 'lib'))) include(join(path, 'lib'), join(out, 'lib'))
    const entries = new Set(Object.values(pkg.exports ?? {}).map(v => typeof v === 'string' ? v : v?.default))
    function addModule(file) {
      if (copied.has(join(out, file))) return
      include(join(path, file), join(out, file))
      const sibling = /^(?:import|export)\s+(?:[^'"\n]*?\sfrom\s+)?['"]\.\/([\w.-]+\.[cm]?js)['"]/gmu
      for (const [, name] of readFileSync(join(out, file), 'utf8').matchAll(sibling)) addModule('lib/' + name)
    }
    for (const match of globSync(patterns, { cwd: path, exclude: [...excludes, '**/node_modules/**', '**/.git/**'] })) {
      const file = slash(match)
      if (!join(path, file).startsWith(path + sep) || file.split('/').includes('node_modules')) throw new Error('Unsafe package file')
      if (declared && /^lib\/[^/]+\.[cm]?js$/u.test(file)) {
        if (files.includes(file) || pkg.main === file || entries.has('./' + file)) addModule(file)
      } else include(join(path, file), join(out, file))
    }
  }

  // Only a declared dependency directory may be a link. Resolve it inside the checkout, never in the output.
  const installed = new Map()
  function dependency(path, out, name, spec, optional, optionalPeer = false) {
    if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/u.test(name) || typeof spec !== 'string') throw new Error('Invalid dependency ' + name)
    safePath(name)
    const shared = name.startsWith('@deepseek-ai/') && spec.startsWith('workspace:') && existsSync(join(root, 'node_modules', name))
    for (let dir = shared ? root : path; ; dir = dirname(dir)) {
      const candidate = join(dir, 'node_modules', name)
      const stat = lstatSync(candidate, { throwIfNoEntry: false })
      if (stat) {
        const source = realpathSync(candidate)
        if (!source.startsWith(root + sep) || realpathSync(dirname(candidate)) !== dirname(candidate)
          || !lstatSync(source).isDirectory()) throw new Error('Unsafe dependency ' + candidate)
        const pkg = json(join(source, 'package.json'), true)
        if (pkg.name !== name && !spec.startsWith('npm:' + pkg.name + '@')) throw new Error('Dependency name mismatch ' + name)
        if (!matchesHost(pkg)) {
          if (optional && name !== system + '-' + host) return
          throw new Error('Package target mismatch ' + name)
        }
        // Reuse only the nearest visible instance. A different version must remain importer-local.
        let dest = dir === root || stat.isSymbolicLink() ? runtime : out
        for (let parent = out; ; parent = dirname(parent)) {
          const visible = installed.get(join(parent, 'node_modules', name))
          if (visible === source) return
          if (visible) {
            dest = out
            break
          }
          if (parent === runtime) break
        }
        collect(source, join(dest, 'node_modules', name), pkg)
        return
      }
      if (dir === root) break
    }
    if ((!optional && !optionalPeer) || name === system + '-' + host) {
      throw new Error('Missing runtime dependency ' + name + ' in ' + path)
    }
  }

  function collect(path, out, pkg = json(join(path, 'package.json'), true)) {
    if (installed.has(out)) {
      if (installed.get(out) !== path) throw new Error('Conflicting runtime package ' + out)
      return
    }
    installed.set(out, path)
    if (/^(?:packages\/[^/]+\/[^/]+|apps\/[^/]+|vendor\/[^/]+|native\/system\/packages\/[^/]+)$/u.test(slash(relative(root, path)))) {
      workspace(path, out, pkg)
    } else include(path, out)
    const deps = { ...pkg.peerDependencies, ...pkg.dependencies, ...pkg.optionalDependencies }
    if (!dev && path === join(root, 'apps/cli')) delete deps['@deepseek-ai/dsh-gis-dev-authoring']
    if (path === join(root, 'packages/gis/bundle-manifest')) deps['js-yaml'] = '*'
    for (const [name, spec] of Object.entries(deps)) {
      const id = name.replace(/^@deepseek-ai\/dsh-/u, '')
      const optional = Object.hasOwn(pkg.optionalDependencies ?? {}, name)
      const optionalPeer = !Object.hasOwn(pkg.dependencies ?? {}, name) && pkg.peerDependenciesMeta?.[name]?.optional === true
      if ((optional || optionalPeer) && name.startsWith('@deepseek-ai/dsh-gis-') && !selected.has(id)) continue
      if (!allowed(id)) throw new Error('Unselected developer dependency ' + name)
      dependency(path, out, name, spec, optional, optionalPeer)
    }
  }

  for (const file of ['package.json', 'scripts/gis-pack/business.py', 'scripts/gis-pack/probe.py',
    'packages/gis/bundle-manifest/compile.mjs', 'packages/gis/bundle-manifest/packs.mjs',
    'packages/gis/bundle-manifest/profiles.json', 'packages/gis/bundle-manifest/packs',
    'packages/gis/plugin-catalog/src/catalog.generated.ts', 'packages/gis/plugin-catalog/v8-extensions.json',
    'skills', ...helpers]) local(file)
  if (existsSync(join(root, 'lib'))) local('lib')
  for (const dir of ['apps/cli', 'packages/core/agent-loop', 'packages/bundle/gis-core', 'packages/gis/launcher-core',
    'packages/gis/bundle-manifest']) collect(join(root, dir), join(runtime, dir))
  for (const file of globSync('packages/{gis,mcp,preset}/*/package.json', { cwd: root })) {
    const pkg = json(join(root, file), true)
    const id = pkg.name?.replace(/^@deepseek-ai\/dsh-/u, '')
    if (allowed(id) && [id, pkg.dshGis?.id, ...Object.keys(pkg.dshGisExtensions ?? {})].some(key => selected.has(key))) {
      collect(dirname(join(root, file)), dirname(join(runtime, file)), pkg)
    }
  }
  if (dev) {
    const dir = 'packages/bundle/gis-dev-authoring'
    collect(join(root, dir), join(runtime, dir))
    for (const file of ['gis-authoring/trial.mjs', 'gis-authoring/scaffold.mjs', 'gis-authoring/inspect.mjs',
      'gis-authoring/probe.mjs', 'gis-skills/check-skills.mjs', 'gis-skills/profiles.mjs', 'gis-pack/tasks.mjs',
      'gis-authoring/runner.bundle.mjs']) local('scripts/' + file)
    if (!regular(join(runtime, 'scripts/gis-authoring/runner.bundle.mjs')).size) throw new Error('Empty runner.bundle.mjs')
    for (const name of ['zod', 'js-yaml', 'typescript']) dependency(root, runtime, name, '*', false)
  }
  generateClosure(runtime)
}

function stage(args) {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    materialized: { type: 'boolean' }, 'include-dev': { type: 'boolean' }, target: { type: 'string', default: host },
  } })
  if (positionals.length !== 3 || !values.materialized) throw new Error('Expected checkout, balanced and new output directory')
  if (!/^(linux|darwin|win32)-(x64|arm64)$/u.test(host) || values.target !== host) throw new Error('Target must match build host')
  const [root, balanced, output] = positionals.map(path => resolve(path))
  if (realpathSync(dirname(output)) !== dirname(output) || [root, balanced].some(dir =>
    realpathSync(dir) !== dir || !lstatSync(dir).isDirectory() || output.startsWith(dir + sep))) throw new Error('Unsafe stage path')
  mkdirSync(output, { mode: 0o700 })
  try {
    const packs = archives(balanced, join(output, 'balanced'), values['include-dev'])
    materialize(root, join(output, 'runtime'), packs)
  } catch (error) {
    rmSync(output, { recursive: true, force: true })
    throw error
  }
}

if (process.argv.slice(2).includes('--materialized')) stage(process.argv.slice(2))
else {
  process.argv.splice(2, 0, 'stage')
  await import('./sign.mjs')
}
