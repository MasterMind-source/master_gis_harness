/** Exercise the built trainer with a real GPU supervisor and the batch SQLite owner. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BatchQueue } from '../../../schedule/schedule/src/batch-queue.ts'
import { approvedTrainer } from '../lib/trainer.js'

const build = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const root = mkdtempSync(join(tmpdir(), 'gis-bridge-'))
const queue = new BatchQueue(root, async () => { throw new Error('No batch action') })
try {
  const task = randomUUID()
  const directory = join(root, task)
  mkdirSync(directory, { mode: 0o700 })
  writeFileSync(join(directory, 'train.json'), '[[1,2,3,4,1],[-1,-2,-3,-4,0]]')
  const events = []
  let watches = 0
  const trainer = approvedTrainer({
    root, image: build.id, trainerSha256: build.staging.trainerSha256, timeoutMs: 60000,
    monitoring: { pollMs: 100, heartbeatMs: 10000, minFreeBytes: 1, budgetMicros: 0, perCallMicros: 1,
      cooldownMs: 5000, intervalMs: 60000, timeoutMs: 1000, trendEpochs: 3, minGain: 0.01 },
    batches: { watchTraining(options, source) {
      watches++
      assert.equal(options.taskId, task)
      return queue.training.watch(options, source)
    } },
    report: event => events.push(event),
  })
  const config = {
    status: 'APPROVED_TRAINER_SOFT_BUDGET', trainerSha256: build.staging.trainerSha256,
    allocatorFraction: 0.75, nvmlLimitBytes: 7680 * 2 ** 20, nvmlPollMs: 20, cgroupRamBytes: 4 * 2 ** 30,
    swapBytes: 0, mountTestVolume: false, onOvershootOrOom: 'KILL_TREE_IMMEDIATELY',
    onMonitorLoss: 'QUARANTINE_DEVICE', releaseAfter: 'NVML_CONTEXT_ZERO',
  }
  const run = input => trainer.run(input, task, AbortSignal.timeout(90000))
  for (const input of [{ ...config, script: 'pass' }, { ...config, trainerSha256: '0'.repeat(64) }]) {
    await assert.rejects(run(input), { code: 'BLOCKED_NO_HW_VRAM_ISOLATION' })
  }
  assert.equal(watches, 0)
  await run(config)
  assert.equal(watches, 1)
  assert.deepEqual(events, [])
  const metrics = readFileSync(join(directory, 'published/metrics.jsonl'), 'utf8').trim().split('\n')
  assert.equal(metrics.length, 20)
  console.log(JSON.stringify({ watches, task, epochs: metrics.length, events, last: JSON.parse(metrics.at(-1)) }))
} finally {
  await queue.close()
  rmSync(root, { force: true, recursive: true })
}
