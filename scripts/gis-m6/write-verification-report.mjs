/** Collect and hash Step 13 evidence after the verification commands have settled. */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import catalog from '../../packages/gis/plugin-catalog/src/catalog.generated.ts'
import { cloud, command, output, read, root, save, sha } from './evidence.mjs'

const git = (...args) => {
  const result = command('git', ['-C', root, ...args])
  assert.equal(result.exitCode, 0, JSON.stringify(result))
  return result.stdout.trim()
}
const gpu = read(join(output, 'gpu-verification.json'))
const matrix = read(join(output, 'platform-matrix.json'))
const r05 = read(join(output, 'r05-benchmarks.json'))
const build = readFileSync(join(output, 'build.log'), 'utf8')
const buildPass = [...build.matchAll(/^run-gates: PASS (.+) \(/gm)].map(match => match[1])
assert.equal(matrix.catalogSha256, sha(join(root, 'packages/gis/plugin-catalog/src/catalog.generated.ts')))
const ids = catalog.entries.map(entry => entry.id)
assert(ids.length > 0)
assert.equal(new Set(ids).size, ids.length)
assert.deepEqual(matrix.rows.map(row => row.id).sort(), [...ids].sort())
assert.equal(Object.keys(r05.domains).length, 5)
for (const [id, status] of Object.entries(cloud)) {
  assert.deepEqual(gpu.cloud[id], status)
  assert.deepEqual(matrix.rows.find(row => row.id === id).acceptance, status)
}
const files = readdirSync(output, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name !== 'verification-report.json')
  .map(entry => join(entry.parentPath, entry.name).slice(output.length + 1)).sort()
const buildStatus = buildPass.length === 10 && /run-gates: 10 passed, 0 failed, 0 skipped/.test(build) ? 'PASS' : 'FAIL'
const boundaryStatus = Object.keys(gpu.tests).length === 9 && Object.values(gpu.tests)
  .every(test => test.status === 'PASS' && test.cpu?.status !== 'FAIL') ? 'PASS' : 'FAIL'
const evidence = Object.fromEntries(files.map(file => [file, { sha256: sha(join(output, file)) }]))
const engineering = [buildStatus, boundaryStatus, r05.engineering].every(status => status === 'PASS') ? 'PASS' : 'FAIL'
const worktree = git('status', '--porcelain')
save(join(output, 'verification-report.json'), {
  generatedAt: new Date().toISOString(),
  startRevision: process.env.GIS_START_REVISION || null,
  revision: git('rev-parse', 'HEAD'), branch: git('branch', '--show-current'), gitClean: worktree === '',
  build: { command: 'pnpm run build', status: buildStatus, gates: buildPass, log: 'build.log' },
  gpu: { boundaryStatus, releaseGates: gpu.releaseGates, report: 'gpu-verification.json' },
  cloud, matrix: { canonicalPlugins: matrix.rows.length, counts: matrix.counts, nonLinux: 'STATIC_AUDIT_ONLY' },
  engineering, scientificBenchmarkVerdict: r05.scientificBenchmarkVerdict,
  r05: Object.fromEntries(Object.entries(r05.domains).map(([id, result]) => [id, {
    engineering: result.engineering, scientificVerdict: result.scientificVerdict, metrics: result.metrics,
  }])),
  evidence,
})
if (engineering !== 'PASS' || r05.scientificBenchmarkVerdict === 'FAIL') process.exitCode = 1
