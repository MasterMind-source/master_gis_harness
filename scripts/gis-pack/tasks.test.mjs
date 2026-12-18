/** Verify the task registry against the business archive generator's profile targets. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { loadTasks, validateTask } from './tasks.mjs'

const tasks = loadTasks()

test('both task manifests require existing v3 profile packs', () => {
  const targets = JSON.parse(execFileSync(process.execPath, ['packages/gis/bundle-manifest/compile.mjs', '--pack-profiles']))
  assert.equal(targets.length, 4)
  assert.deepEqual(tasks.map(task => [task.title, task.pack]), [
    ['双期水体监测', 'gis-pack-remote-sensing'], ['洪泛初筛', 'gis-pack-terrain-hydro'],
  ])
  for (const task of tasks) {
    assert.equal(task.kind, 'task-manifest')
    assert.equal(task.installablePack, false)
    assert.ok(targets.some(profile => profile.id === task.profile))
  }
})

test('rejects package flags, unknown or mismatched references and missing work or outputs', () => {
  const [water, flood] = tasks
  for (const change of [
    { kind: 'profile' }, { installablePack: true }, { installablePack: undefined }, { payload: {} },
    { formatVersion: 6 }, { manifestVersion: 6 }, { profile: 'missing' }, { pack: flood.pack },
    { steps: [] }, { artifacts: [] }, { skills: ['skill-gis-environment-diagnosis'] },
    { steps: flood.steps }, { steps: [{ ...water.steps[0], tool: water.steps[1].tool }] },
  ]) assert.throws(() => validateTask({ ...water, ...change }), Error, JSON.stringify(change))
})
