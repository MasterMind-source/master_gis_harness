import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import * as Gnss from '../../packages/gis/gnss-processing/lib/index.js'
import { validateHandoff } from './contracts.mjs'
import { nativeHost, toolCaller } from './native-host.mjs'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

test('D01 hands off a native GPS observation inspection with authenticated prefix scope', async t => {
  const evidenceRoot = resolve(process.env.GIS_HANDOFF_EVIDENCE_DIR)
  const fixtures = resolve(process.env.GIS_GNSS_FIXTURES)
  const runtimeRoot = resolve(process.env.GIS_GNSS_RUNTIME)
  const workspaceRoot = await mkdtemp(join(evidenceRoot, 'd01-'))
  await mkdir(join(workspaceRoot, 'assets'))
  await mkdir(join(workspaceRoot, 'runs'))
  const { inputs } = JSON.parse(await readFile(join(fixtures, 'fixture.json')))
  const observation = inputs.find(item => item.path === 'assets/ab020270.21o')
  const wrongTime = inputs.find(item => item.path === 'assets/wrong-time.21o')
  await copyFile(join(fixtures, 'ab020270.21o'), join(workspaceRoot, observation.path))
  await copyFile(join(fixtures, 'controls/wrong-time.21o'), join(workspaceRoot, wrongTime.path))
  assert.equal(sha256(await readFile(join(workspaceRoot, observation.path))), observation.sha256)

  const ctx = await nativeHost(t, workspaceRoot)
  await ctx.plugin(Gnss, { workspaceRoot, runtimeRoot, inputs: [observation, wrongTime] })
  const call = toolCaller(ctx, workspaceRoot, 'gnss-handoff')
  const tool = 'gnss.inspect_observation'
  await call(tool, { input_path: wrongTime.path }, /UNSUPPORTED_RINEX/)
  await call(tool, { input_path: 'assets/unapproved.21o' }, /PATH_DENIED/)
  assert.deepEqual(await readdir(join(workspaceRoot, 'runs')), [])
  const output = await call(tool, { input_path: observation.path, max_epochs: 8 })
  const receipt = JSON.parse(await readFile(join(workspaceRoot, output.receiptRef)))
  const inspectionBytes = await readFile(join(workspaceRoot, output.inspectionRef))
  const inspection = JSON.parse(inspectionBytes)
  assert.equal(receipt.input.sha256, observation.sha256)
  assert.equal(receipt.input.timeScale, 'GPS')
  assert.equal(receipt.method.timeConversion, 'NONE')
  assert.deepEqual(receipt.outputs['inspection.json'], { sha256: sha256(inspectionBytes), bytes: inspectionBytes.length })
  assert.deepEqual(inspection.statistics, output.statistics)
  assert.equal(inspection.statistics.epochsScanned, 8)
  assert.deepEqual(receipt.scope, { complete: false, scanned: 8, totalEpochs: null, stopReason: 'EPOCH_LIMIT' })
  const handoff = {
    contract: 'D01-OBSERVATION', schemaVersion: 1, format: receipt.input.format,
    timeSystem: 'GPST', sourceSha256: receipt.input.sha256, inspectionSha256: receipt.outputs['inspection.json'].sha256,
    epochsScanned: receipt.scope.scanned, complete: receipt.scope.complete, totalEpochs: receipt.scope.totalEpochs,
  }
  validateHandoff(handoff)
  assert.throws(() => validateHandoff({ ...handoff, totalEpochs: 8 }), /GNSS_OBSERVATION_SCOPE_INVALID/)
})
