/** Audit checked-in GIS packages and required runtime dependencies for each canonical plugin. */
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { cloud, output, read, root, save, sha } from './evidence.mjs'

const gis = join(root, 'packages/gis')
const catalogFile = join(gis, 'plugin-catalog/src/catalog.generated.ts')
const catalog = (await import(catalogFile)).default
const packagePrefix = '@deepseek-ai/dsh-'
assert.equal(catalog.entries.length, 108)
assert.equal(new Set(catalog.entries.map(entry => entry.id)).size, 108)
const native = 'NATIVE_SUPPORTED'
const isolated = 'LINUX_CONTAINER_OR_REMOTE_ONLY'
const reject = 'EXPLICIT_REJECT'
const packagesByName = new Map()
const packageDirectories = new Set()
for (const directory of readdirSync(gis).sort()) {
  const manifest = join(gis, directory, 'package.json')
  if (!existsSync(manifest)) continue
  const { name } = read(manifest)
  assert(!packagesByName.has(name), `Duplicate GIS package name: ${name}`)
  packagesByName.set(name, directory)
  packageDirectories.add(directory)
}
const cache = new Map()

function inspect(name, visited = new Set()) {
  if (visited.has(name)) return []
  visited.add(name)
  const base = join(gis, name)
  if (!cache.has(name)) {
    const manifest = read(join(base, 'package.json'))
    const sources = existsSync(join(base, 'src')) ? readdirSync(join(base, 'src'), { recursive: true }).map(file => join('src', file)) : []
    const files = [...new Set([...sources, ...(manifest.files ?? []).filter(file => file.endsWith('.py') && existsSync(join(base, file)) && !file.startsWith('lib/'))])]
      .filter(file => /\.(?:[cm]?ts|[cm]?js|py|json)$/u.test(file) && !file.endsWith('.generated.ts'))
    const matches = /process\.(?:platform|arch)|sys\.platform|platform\.system\(|bwrap|--unshare|\/usr\/(?:bin|lib|share)|linux-x64|manylinux|rnx2rtkp|sandbox-exec|runtimeRoot|spawn\(|LocalSubprocessRuntime|pysheds|pycolmap|osgeo|onnxruntime|pdal|rtklib|georinex|opencv|qgis|whitebox|grass/i
    const findings = files.flatMap(file => {
      const path = join(base, file)
      return readFileSync(path, 'utf8').split('\n').flatMap((line, index) => matches.test(line)
        ? [{ file: relative(root, path), line: index + 1, excerpt: line.trim().slice(0, 200) }] : [])
    })
    cache.set(name, { name: manifest.name, files, findings,
      dependencies: Object.keys(manifest.dependencies ?? {}), optionalDependencies: Object.keys(manifest.optionalDependencies ?? {}),
      manifest: relative(root, join(base, 'package.json')) })
  }
  const data = cache.get(name)
  return [data, ...data.dependencies.flatMap(dep => packagesByName.has(dep) ? inspect(packagesByName.get(dep), visited) : [])]
}

const rows = catalog.entries.map(entry => {
  assert(entry.id.startsWith('gis-'), `Invalid GIS catalog ID: ${entry.id}`)
  const canonicalName = packagePrefix + entry.id
  if (entry.packageName !== null) assert.equal(entry.packageName, canonicalName, `GIS catalog package mismatch for ${entry.id}`)
  const directory = packagesByName.get(canonicalName) ?? entry.id.slice(4)
  const evidence = packageDirectories.has(directory) ? inspect(directory) : []
  const findings = evidence.flatMap(item => item.findings)
  const linuxWorker = findings.some(item => /bwrap|--unshare|\/usr\/(?:bin|lib|share)|linux-x64|manylinux|platform.*linux/i.test(item.excerpt))
    || evidence.some(item => item.files.some(file => file.endsWith('.py')))
  const acceptance = cloud[entry.id]
  const manifest = evidence[0]?.manifest ?? null
  const linuxEvidence = findings.find(item => /bwrap|--unshare|\/usr\/(?:bin|lib|share)|linux-x64|manylinux|platform.*linux/i.test(item.excerpt))
  const pythonWorker = evidence.flatMap(item => item.files
    .map(file => join(item.manifest.replace('/package.json', ''), file))).find(file => file.endsWith('.py'))
  const isolationEvidence = linuxEvidence ? `${linuxEvidence.file}:${linuxEvidence.line}` : pythonWorker
  const reason = acceptance ? 'Remote service requires an admitted endpoint and credentials. Cloud acceptance deferred.'
    : !manifest ? 'Canonical catalog entry has no checked-in package manifest or executable implementation.'
    : linuxWorker ? `Linux worker or runtime indicated by ${isolationEvidence}.`
    : 'Checked-in package uses the host Node runtime with no Linux worker found in its required GIS dependency closure.'
  const platform = (classification, audit) => ({ classification, audit, reason })
  return { id: entry.id, catalogPackage: entry.packageName, catalogTools: entry.tools, manifest, acceptance,
    linux: platform(acceptance ? isolated : manifest ? native : reject, 'STATIC_SOURCE_AUDIT'),
    macos: platform(acceptance || linuxWorker ? isolated : manifest ? native : reject, 'STATIC_AUDIT_ONLY'),
    windows: platform(acceptance || linuxWorker ? isolated : manifest ? native : reject, 'STATIC_AUDIT_ONLY'),
    evidence }
})
const counts = Object.fromEntries(['linux','macos','windows'].map(os => [os, Object.fromEntries(
  [native, isolated, reject].map(status => [status, rows.filter(row => row[os].classification === status).length]))]))
const guidance = {
  linux: 'Use the pinned binaries and Bubblewrap with its declared bindings and resources. This matrix describes platform eligibility conditional on artifact availability.',
  macos: 'STATIC_AUDIT_ONLY (静态审计口径). Use an isolated Linux VM/container or an approved remote service for Linux workers. Native worker ports require separately validated Seatbelt filesystem/network policy and process-tree cleanup.',
  windows: 'STATIC_AUDIT_ONLY (静态审计口径). Use WSL2/Linux container or an approved remote service for Linux workers. Native worker ports require Job Objects for process-tree lifecycle and separate filesystem/network enforcement.',
}
save(join(output, 'platform-matrix.json'), { catalog: relative(root, catalogFile), catalogSha256: sha(catalogFile), counts, guidance, cloud, rows })
const lines = rows.map(row => `| ${row.id} | ${row.linux.classification} | ${row.macos.classification} | ${row.windows.classification} | ${row.acceptance?.status ?? ''} | ${row.linux.reason} ${row.manifest ?? ''} |`)
writeFileSync(join(output, 'platform-matrix.md'), [
  '# GIS platform support matrix', '', ...Object.values(guidance), '', 'Cloud acceptance status DEFERRED_BY_USER (云端暂缓).', '',
  ...Object.entries(counts).map(([os, values]) => `- ${os} — ${Object.entries(values).map(([key, count]) => `${key} ${count}`).join(', ')}`),
  '', '| Plugin | Linux | macOS | Windows | Acceptance | Basis |', '|---|---|---|---|---|---|', ...lines, '',
].join('\n'))
