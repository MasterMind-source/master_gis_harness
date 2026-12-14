/** Materialize the shipped, host-platform workspace dependencies in a pnpm deployment. */
import { cpSync, existsSync, globSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [workspace, installation] = process.argv.slice(2).map(path => resolve(path))
const { materializeStagedLinks } = await import(pathToFileURL(join(workspace, 'scripts/build-exe-for-python-sdk-staging.ts')))
const workspacePackages = new Map()
for (const pattern of ['packages/*/*/package.json', 'apps/*/package.json', 'vendor/*/package.json', 'native/**/package.json']) {
  for (const path of globSync(pattern, { cwd: workspace, exclude: ['**/node_modules/**', '**/lib/**'] })) {
    const file = join(workspace, path)
    const metadata = JSON.parse(readFileSync(file))
    workspacePackages.set(metadata.name, { path: dirname(file), metadata })
  }
}
await materializeStagedLinks(installation)

function install(name) {
  const source = workspacePackages.get(name)
  if (!source) throw new Error(`Missing source artifact for ${name}`)
  const destination = join(installation, 'node_modules', name)
  mkdirSync(destination, { recursive: true })
  for (const pattern of ['package.json', ...(source.metadata.files ?? ['lib', 'LICENSE', 'README.md'])]) {
    for (const file of globSync(pattern, { cwd: source.path })) {
      if (file === 'node_modules') continue
      const to = join(destination, file)
      mkdirSync(dirname(to), { recursive: true })
      cpSync(join(source.path, file), to, { recursive: true, dereference: true })
    }
  }
  console.log(`Materialized production dependency ${name}`)
  return join(destination, 'package.json')
}

function installedMetadata() {
  return globSync('node_modules/**/package.json', { cwd: installation, exclude: ['**/.pnpm/**'] })
    .map(file => join(installation, file))
}

function installedAt(name, parent) {
  let current = dirname(parent)
  while (current.startsWith(installation)) {
    const entry = join(current, 'node_modules', name, 'package.json')
    if (existsSync(entry)) return entry
    current = dirname(current)
  }
  return undefined
}

const pending = [join(installation, 'package.json'), ...installedMetadata()]
const inspected = new Set()
while (pending.length) {
  const path = pending.pop()
  if (inspected.has(path)) continue
  inspected.add(path)
  const pkg = JSON.parse(readFileSync(path))
  for (const [name, version] of Object.entries({ ...pkg.peerDependencies, ...pkg.dependencies })) {
    if (typeof version !== 'string' || !version.startsWith('workspace:') || !workspacePackages.has(name) || installedAt(name, path)) continue
    pending.push(install(name))
  }
}

for (const scope of readdirSync(join(installation, 'node_modules'), { withFileTypes: true })) {
  if (scope.isSymbolicLink()) throw new Error(`Unexpected unresolved package link: ${scope.name}`)
}
