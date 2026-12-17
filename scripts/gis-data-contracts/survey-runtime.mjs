import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import * as SurveyAdjustment from '../../packages/gis/survey-adjustment/lib/index.js'
import * as SurveyEngineering from '../../packages/gis/survey-engineering/lib/index.js'
import { validateHandoff } from './contracts.mjs'
import { nativeHost, toolCaller } from './native-host.mjs'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const source = 'Synthetic leveling observations with section distances from the USACE setout control'
const verticalDatum = 'LOCAL:HANDOFF-LEVEL'

function leveling(distances, withDatum = true) {
  const datum = withDatum ? 'z="100" fix="Z"' : 'adj="Z"'
  const rows = [1.001, 0.999, 1.000].map((height, i) =>
    `<dh from="STATION" to="NORTH" val="${height}" dist="${distances[i]}"/>`).join('\n')
  return `<?xml version="1.0"?>
<gama-local xmlns="http://www.gnu.org/software/gama/gama-local">
<network axes-xy="sw" angles="right-handed">
<parameters sigma-apr="3.00" conf-pr="0.95" tol-abs="1000" sigma-act="apriori"/>
<points-observations>
<point id="STATION" ${datum}/>
<point id="NORTH" adj="Z"/>
<height-differences>
${rows}
</height-differences>
</points-observations>
</network>
</gama-local>
`
}

test('D03 consumes setout distances in leveling and joins adjusted heights by control ID', async t => {
  const evidenceRoot = resolve(process.env.GIS_HANDOFF_EVIDENCE_DIR)
  const backendPath = resolve(process.env.GIS_GAMA_BINARY)
  const fixtures = resolve(process.env.GIS_SURVEY_FIXTURES)
  const workspaceRoot = await mkdtemp(join(evidenceRoot, 'd03-'))
  await mkdir(join(workspaceRoot, 'assets'))
  await mkdir(join(workspaceRoot, 'runs'))
  const { inputs: setoutInputs } = JSON.parse(await readFile(join(fixtures, 'fixture.json')))
  const approval = setoutInputs.find(item => item.path === 'assets/usace.setout.json')
  await copyFile(join(fixtures, 'cases/usace.setout.json'), join(workspaceRoot, approval.path))
  const ctx = await nativeHost(t, workspaceRoot)
  await ctx.plugin(SurveyEngineering, { workspaceRoot, inputs: [approval] })
  const call = toolCaller(ctx, workspaceRoot, 'survey-handoff')
  const setout = await call('survey.setout_points', { input: approval.path, output: 'runs/setout' })
  const setoutData = JSON.parse(await readFile(join(workspaceRoot, setout.setoutRef)))
  const sight = setoutData.results.find(row => row.targetId === 'NORTH')
  assert.equal(sight.distanceM, 120)
  const lengthKm = sight.distanceM / 1000
  const controls = [
    ['level', leveling([lengthKm, lengthKm, lengthKm])],
    ['invalid-weight', leveling([lengthKm, lengthKm, 0])],
    ['singular', leveling([lengthKm, lengthKm, lengthKm], false)],
  ]
  const inputs = []
  for (const [name, gkf] of controls) {
    const path = 'assets/' + name + '.gkf'
    await writeFile(join(workspaceRoot, path), gkf)
    inputs.push({ path, sha256: sha256(gkf), source, sourceVersion: '1', license: 'CC0-1.0', verticalDatum, heightType: 'LOCAL' })
  }
  await ctx.plugin(SurveyAdjustment, {
    workspaceRoot, backendPath, backendSha256: '1e1a8cf304216a24b56feaf8302a024a8ddf6f4d53c2ff2cf2b2f29c5de7a3a9', inputs,
  })
  const adjusted = await call('survey.adjust_network', { input: inputs[0].path, output: 'runs/level' })
  const level = JSON.parse(await readFile(join(workspaceRoot, adjusted.adjustmentRef)))
  const point = level.points.find(row => row.id === sight.targetId)
  assert(Math.abs(point.heightM - 101) < 1e-6)
  assert(level.observations.every(row => row.sourceDistanceKm === lengthKm))
  const stats = level.statistics
  const record = {
    contract: 'D03', schemaVersion: 1, unit: adjusted.reference.unit, verticalDatum: adjusted.reference.verticalDatum,
    observations: stats.observationCount, unknowns: stats.unknownCount, dof: stats.degreesOfFreedom,
    rank: stats.unknownCount - stats.datumDefect, chiSquare: stats.weightedSumSquares,
    closureM: level.observations[0].observedM - level.observations[1].observedM,
    inverseVarianceWeights: level.observations.map(obs => 1 / obs.priorStddevM ** 2),
  }
  validateHandoff(record)
  assert.throws(() => validateHandoff({ ...record, rank: 0 }), /SURVEY_RANK_DEFICIENT/)
  await call('survey.adjust_network', { input: inputs[1].path, output: 'runs/weight-refusal' }, /INVALID_WEIGHT/)
  await call('survey.adjust_network', { input: inputs[2].path, output: 'runs/singular-refusal' }, /INSUFFICIENT_NETWORK/)
})
