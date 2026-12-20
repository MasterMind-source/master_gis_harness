import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import { outputSchema, checkInspection, workflowContract } from '../src/index.ts'
import { governance, publicationEvidence } from '../src/v8.ts'

const detail = {
  statistics: {
    station: 'TEST', rinexVersion: '2.11', timeScale: 'GPS',
    firstEpochGps: '2021-02-03T01:00:00.0000000', lastEpochGps: '2021-02-03T01:00:30.0000000',
    declaredIntervalSeconds: 30, epochsScanned: 2, complete: true, totalEpochs: 2, stopReason: 'EOF',
    satellitesSeen: 2, satelliteEpochs: 3, observationsPresent: 5, observationsMissing: 1,
    irregularIntervals: 0, phaseLliFields: 2, phaseLossOfLockBit0: 1, powerFailureEpochs: 0, commentEvents: 0,
  },
  checks: { headerConsistency: 'PASS', epochSequence: 'PASS', missingObservations: 'WARN',
    intervalConsistency: 'PASS', lossOfLockIndicators: 'WARN' },
  observations: [{ code: 'C1', present: 3, missing: 0 }, { code: 'L1', present: 2, missing: 1 }],
  minimumIntervalSeconds: 30, maximumIntervalSeconds: 30, satellites: ['G01', 'G02'],
}

test('RINEX readback reconciles per-code totals, LLI, satellite identities and sampling bounds', () => {
  assert.deepEqual(checkInspection(detail), detail)
  for (const change of [
    { observations: [...detail.observations, detail.observations[0]] },
    { observations: [{ code: 'C1', present: 5, missing: 1 }] },
    { statistics: { ...detail.statistics, phaseLliFields: 3 } },
    { statistics: { ...detail.statistics, totalEpochs: 2, complete: false, stopReason: 'EPOCH_LIMIT' } },
    { checks: { ...detail.checks, intervalConsistency: 'UNKNOWN' } },
    { satellites: ['G01', 'G01'] }, { maximumIntervalSeconds: 60 },
  ]) assert.equal(checkInspection({ ...detail, ...change }), undefined, JSON.stringify(change))
})

test('inspection evidence is deterministic and binds the primary bytes', () => {
  const bytes = Buffer.from(JSON.stringify(detail))
  const facts = [['epochs', 2, 'epochs', 'Checked GPS epochs', 'statistics.epochsScanned']]
  assert.doesNotThrow(() => valueSchemaSpecToJsonSchema(outputSchema))
  const evidence = publicationEvidence('runs/gnss-fixture/inspection.json', bytes, facts)
  assert.equal(evidence.verifiedFacts[0].readbackHash, createHash('sha256').update(bytes).digest('hex'))
  assert.equal(evidence.receiptVersion, 'gis.receipt.v2')
  assert.deepEqual(evidence, publicationEvidence(evidence.output.path, bytes, facts))
  assert.equal(workflowContract.inputs[0].dataType, 'rinex-observation')
  assert.deepEqual(governance, { workload: 'standard', cpuThreads: 1 })
})
