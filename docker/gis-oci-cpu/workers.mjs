/** Exercise image-owned runtimes through production worker entry points and manifests. */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { runStaged, withSandbox } from '../../packages/gis/sandbox-runner/src/index.ts'

process.env.GIS_SANDBOX_MODE = 'L1_OCI'
process.env.GIS_OCI_ENGINE = 'docker'
const root = await mkdtemp(join(tmpdir(), 'gis-cpu-smoke-'))
const worker = name => resolve(import.meta.dirname, '../../packages/gis', name, 'src/backend.py')
const signal = AbortSignal.timeout(90000)
const [container, oid, digest] = process.argv.slice(2)
try {
  if (container) {
    const result = await withSandbox({
      root, worker: worker('ext-postgis'), inputs: [], inputBytes: 65536, outputBytes: 1048576,
      stdoutBytes: 65536, memoryBytes: 536870912,
      postgis: { socket: `container:${container}/.s.PGSQL.5432`, port: 5432 },
    }, signal, async job => {
      await job.prepare('request.json', JSON.stringify({
        mode: 'query', port: 5432, relationOid: Number(oid), datasetRevision: 'wp3-3a',
        datasetSha256: digest, center: [500000, 4500000], radiusM: 10, limit: 1,
      }))
      await writeFile(join(job.input, '../app/cancel'), '0', { flag: 'wx' })
      return JSON.parse((await job.run({})).stdout)
    })
    console.log(JSON.stringify(result))
    assert.deepEqual(result, { status: 'ok', ids: ['1'], truncated: false, checkedPoints: 2 })
  } else {
    const results = {}
    for (const [name, kind, venv] of [
      ['time-cube', 'deps', 'time-cube'], ['stat-regression', 'runtime', 'stat-regression'],
      ['ext-otb', 'otb'], ['ext-whitebox', 'whitebox'], ['3d-analysis', 'approved'],
      ['stat-pattern', 'deps', 'stat-pattern'],
    ]) {
      try {
        results[name] = JSON.parse(await runStaged({
          root, worker: worker(name), probe: true, stdoutBytes: 65536, deployment: { kind, venv, root },
          cwd: name === 'time-cube' ? 'scratch' : 'input',
        }, signal))
      } catch (error) {
        results[name] = { status: 'error', code: error.code ?? error.message }
      }
    }
    console.log(JSON.stringify(results, null, 2))
    if (Object.values(results).some(result => result.status !== 'ready')) process.exitCode = 1
  }
} finally {
  await rm(root, { recursive: true, force: true })
}
