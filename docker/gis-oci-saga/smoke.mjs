/** Exercise both the hashed SAGA deployment and real GDAL readback through the runner. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { withSandbox } from '../../packages/gis/sandbox-runner/src/index.ts'

process.env.GIS_SANDBOX_MODE = 'L1_OCI'
process.env.GIS_OCI_ENGINE = 'docker'
const workspace = await mkdtemp(join(tmpdir(), 'gis-saga-smoke-'))
const archive = join(process.env.GIS_RUNS ?? resolve(import.meta.dirname, '../../../runs'), 'gis-ext-saga-gis-JWTRotZp')
const { components } = JSON.parse(await readFile(join(archive, 'runtime.json'), 'utf8'))
const checks = Object.fromEntries(Object.entries(components).map(([path, digest]) => ['/saga/' + path, digest]))
try {
  const source = await readFile(join(archive, 'raw/usgs-3dep.tif'))
  assert.equal(createHash('sha256').update(source).digest('hex'), '5b0b40ba345ebd294064635b63d6db087f6080056bd14a13143c63a2ef09c930')
  const spec = {
    root: workspace, image: 'gis-oci-saga', checks, deployment: { kind: 'saga', root: archive },
    worker: resolve(import.meta.dirname, '../../packages/gis/ext-saga-gis/src/backend.py'),
    inputs: [], inputBytes: 1048576, outputBytes: 8388608, stdoutBytes: 65536,
  }
  const probe = await withSandbox(spec, AbortSignal.timeout(60000), async job => JSON.parse((await job.run({}, ['--probe'])).stdout))
  assert.equal(probe.status, 'ready', JSON.stringify(probe))
  const receipt = await withSandbox(spec, AbortSignal.timeout(60000), async job => {
    await job.prepare('source.tif', source)
    await job.prepare('request.json', JSON.stringify({ radiusCells: 2, maxCells: 100000 }))
    const { stdout, outputs } = await job.run({})
    const result = JSON.parse(stdout)
    assert.equal(result.status, 'ok', stdout)
    assert.equal(result.hash, outputs['filtered.tif'].sha256)
    assert.equal(result.validCells, 8464)
    await job.readback()
    return result
  })
  console.log(JSON.stringify({ probe, receipt }, null, 2))
} finally {
  await rm(workspace, { recursive: true, force: true })
}
