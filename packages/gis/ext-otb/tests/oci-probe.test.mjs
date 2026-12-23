import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply, Config } from '../src/index.ts'

test('the OCI Sobel engine registers with an empty optional recipe hash table', {
  skip: process.env.GIS_OTB_OCI_PROBE !== '1',
}, async () => {
  assert.equal(process.env.GIS_SANDBOX_MODE, 'L1_OCI')
  assert(process.env.GIS_RESOURCE_BROKER_DB)
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'otb-oci-probe-'))
  try {
    const config = Config({
      workspaceRoot, backendRoot: '/otb',
      datasets: [{ path: 'control.tif', sha256: 'a'.repeat(64), source: 'Test control' }],
    })
    assert.deepEqual(config.recipeBackendHashes, {})
    let registered = false
    await apply({ effect() { registered = true } }, config)
    assert(registered)
  } finally {
    await rm(workspaceRoot, { recursive: true })
  }
})
