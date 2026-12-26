/** Collect and hash Step 13 evidence after the verification commands have settled. */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildGates } from '../build.ts'

/**
 * Check that a complete build log records one pass for each configured gate and ends with a successful summary.
 * @param {string} cwd - Repository root used to resolve the complete build gates.
 * @param {string} log - Combined output of the build command.
 * @returns {{status: 'PASS' | 'FAIL', gates: string[]}} The status and logged pass labels in report order.
 */
export function validateBuildLog(cwd, log) {
  const expected = new Set(buildGates(cwd, 'complete').map(gate => gate.label))
  const passes = [...log.matchAll(/^run-gates: PASS (.+) \(\d+\.\d{2}s\)$/gm)]
  const gates = passes.map(match => match[1])
  const summary = [...log.matchAll(/^run-gates: (\d+) passed, (\d+) failed, (\d+) skipped in \d+\.\d{2}s\.$/gm)].at(-1)
  const complete = gates.length === expected.size && new Set(gates).size === gates.length
    && gates.every(label => expected.has(label))
  const successful = summary !== undefined && summary.index > (passes.at(-1)?.index ?? -1)
    && Number(summary[1]) === expected.size && Number(summary[2]) === 0 && Number(summary[3]) === 0
  return { status: complete && successful ? 'PASS' : 'FAIL', gates }
}

async function main() {
  const { cloud, command, output, read, root, save, sha } = await import('./evidence.mjs')
  const { default: catalog } = await import('../../packages/gis/plugin-catalog/src/catalog.generated.ts')
  const git = (...args) => {
    const result = command('git', ['-C', root, ...args])
    assert.equal(result.exitCode, 0, JSON.stringify(result))
    return result.stdout.trim()
  }
  const gpu = read(join(output, 'gpu-verification.json'))
  const matrix = read(join(output, 'platform-matrix.json'))
  const r05 = read(join(output, 'r05-benchmarks.json'))
  const build = validateBuildLog(root, readFileSync(join(output, 'build.log'), 'utf8'))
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
  const boundaryStatus = Object.keys(gpu.tests).length === 9 && Object.values(gpu.tests)
    .every(test => test.status === 'PASS' && test.cpu?.status !== 'FAIL') ? 'PASS' : 'FAIL'
  const evidence = Object.fromEntries(files.map(file => [file, { sha256: sha(join(output, file)) }]))
  const engineering = [build.status, boundaryStatus, r05.engineering].every(status => status === 'PASS') ? 'PASS' : 'FAIL'
  const worktree = git('status', '--porcelain')
  save(join(output, 'verification-report.json'), {
    generatedAt: new Date().toISOString(),
    startRevision: process.env.GIS_START_REVISION || null,
    revision: git('rev-parse', 'HEAD'), branch: git('branch', '--show-current'), gitClean: worktree === '',
    build: { command: 'pnpm run build', ...build, log: 'build.log' },
    gpu: { boundaryStatus, releaseGates: gpu.releaseGates, report: 'gpu-verification.json' },
    cloud, matrix: { canonicalPlugins: matrix.rows.length, counts: matrix.counts, nonLinux: 'STATIC_AUDIT_ONLY' },
    engineering, scientificBenchmarkVerdict: r05.scientificBenchmarkVerdict,
    r05: Object.fromEntries(Object.entries(r05.domains).map(([id, result]) => [id, {
      engineering: result.engineering, scientificVerdict: result.scientificVerdict, metrics: result.metrics,
    }])),
    evidence,
  })
  if (engineering !== 'PASS' || r05.scientificBenchmarkVerdict === 'FAIL') process.exitCode = 1
}

if (import.meta.main) await main()
