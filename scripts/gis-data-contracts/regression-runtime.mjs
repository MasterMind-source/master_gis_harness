import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import * as Regression from '../../packages/gis/stat-regression/lib/index.js'
import { nativeHost, toolCaller } from './native-host.mjs'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

test('D07 native HC3 regression binds output to the input and rejects singular or undersized designs', async t => {
  const evidenceRoot = resolve(process.env.GIS_HANDOFF_EVIDENCE_DIR)
  const fixtures = resolve(process.env.GIS_REGRESSION_FIXTURES)
  const runtimeRoot = resolve(process.env.GIS_REGRESSION_RUNTIME)
  const workspaceRoot = await mkdtemp(join(evidenceRoot, 'd07-'))
  await mkdir(join(workspaceRoot, 'runs'))
  await cp(join(fixtures, 'assets'), join(workspaceRoot, 'assets'), { recursive: true })
  const { control, rank, eligible } = JSON.parse(await readFile(join(fixtures, 'requests.json')))
  const ctx = await nativeHost(t, workspaceRoot)
  await ctx.plugin(Regression, { workspaceRoot, runtimeRoot })
  const call = toolCaller(ctx, workspaceRoot, 'regression-handoff')
  const request = { model: 'ols_hc3', data: control, assumptions: eligible, alpha: 0.05,
    multiple_testing: 'holm_all_parameters', output_name: 'control' }
  const value = await call('spatial.regression.fit', request)
  assert.equal(value.scientific_validation, 'UNVERIFIED')
  assert.equal(value.n, 8)
  assert.equal(value.p, 2)
  const receipt = JSON.parse(await readFile(join(workspaceRoot, value.receipt_ref)))
  assert.equal(receipt.inputs.data.sha256, control.sha256)
  assert.equal(receipt.backend.version, '0.14.5')
  for (const [file, metadata] of Object.entries(receipt.outputs)) {
    const bytes = await readFile(join(workspaceRoot, 'runs/control', file))
    assert.deepEqual(metadata, { sha256: sha256(bytes), bytes: bytes.length })
  }
  const qc = JSON.parse(await readFile(join(workspaceRoot, 'runs/control/qc.json')))
  assert.equal(qc.rank, 3)
  await call('spatial.regression.fit', { ...request, data: rank, output_name: 'rank-refusal' }, /RANK_DEFICIENT/)
  const short = JSON.parse(await readFile(join(workspaceRoot, control.ref)))
  for (const field of ['ids', 'X', 'y']) short[field] = short[field].slice(0, 3)
  const shortBytes = JSON.stringify(short)
  const ref = 'assets/short.json'
  await writeFile(join(workspaceRoot, ref), shortBytes)
  await call('spatial.regression.fit',
    { ...request, data: { ref, sha256: sha256(shortBytes) }, output_name: 'sample-refusal' }, /RESOURCE_OR_SAMPLE_LIMIT/)
  assert.deepEqual(await readdir(join(workspaceRoot, 'runs')), ['control'])
})
