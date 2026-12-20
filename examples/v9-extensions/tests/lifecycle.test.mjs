import assert from 'node:assert/strict'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { confirmExample, exampleWorkspace, loadExample, openWorkbench, sha256, trialExample } from '../lifecycle.mjs'

const approval = { confirmed: true, approvedBy: 'example-test-reviewer', approvalNote: 'Synthetic numerical acceptance sample' }
const inputName = 'observations.json'
const sci = { backend: 'L1_OCI', image: 'gis-oci-sci:v9', network: 'none', exitCode: 0 }

function near(actual, expected) {
  assert(typeof actual === 'number' && Math.abs(actual - expected) <= 1e-12 * Math.max(1, Math.abs(expected)),
    'Expected ' + expected + ', received ' + actual)
}

function checkMetrics(actual, expected) {
  for (const [key, value] of Object.entries(expected)) {
    if (typeof value === 'number') near(actual[key], value)
    else assert.deepEqual(actual[key], value, key)
  }
}

function checkTimeSeries(value, rows) {
  assert.equal(value.n, 8)
  assert.equal(value.climatology_basis, 'observation_cycle')
  assert.deepEqual(value.climatology.map(({ period, n, mean }) => ({ period, n, mean })), [
    { period: 0, n: 4, mean: 14.5 }, { period: 1, n: 4, mean: 14 },
  ])
  near(value.climatology[0].std, Math.sqrt(107.25))
  checkMetrics(value.theil_sen_mann_kendall, {
    slope: 67 / 24, intercept: 17 / 8, S: 16, variance: 196 / 3, Z: 1.8557687223952255,
    p_value: 0.06348653056076756, trend: 'no_trend',
  })
  checkMetrics(value.segmented, {
    breakpoint_index: 4, breakpoint_timestamp: '2020-01-05T00:00:00+00:00',
    pre_slope: 13 / 5, post_slope: -22 / 5, slope_delta: -7, single_sse: 7243 / 21,
    segmented_sse: 52 / 5, sse_improvement: 7243 / 21 - 52 / 5,
    delta_bic: 8 * Math.log((7243 / 21) / (52 / 5)) - 3 * Math.log(8),
  })
  if (!rows) return
  assert.equal(rows.length, 8)
  near(rows[0].anomaly, -12.5)
  near(rows[0].z_anomaly, -12.5 / Math.sqrt(107.25))
}

function checkValidation(value, rows) {
  checkMetrics(value, {
    n: 4, R: 7 / Math.sqrt(65), R2: 49 / 65, Bias: 2, RMSE: Math.sqrt(5), ubRMSE: 1, MAE: 2,
    TC: { n: 8, sigma_x: 1, sigma_y: 2, sigma_z: 4, snr_x: 9, snr_y: 9, snr_z: 81 / 16 },
  })
  near(value.RMSE ** 2, value.Bias ** 2 + value.ubRMSE ** 2)
  if (!rows) return
  assert.deepEqual(rows.map(({ reference, error }) => [reference, error]), [[1, 1], [2, 3], [3, 1], [4, 3]])
  for (const row of rows) {
    assert.deepEqual(row.stations.map(({ station_id, time_offset_seconds, weight }) => [station_id, time_offset_seconds, weight]),
      [['a', 60, 0.25], ['b', 60, 0.75]])
  }
}

const operators = [
  { id: 'long-term-time-series', tag: 'time_series.trend', params: { period: 2, artifact: 'json' },
    artifact: 'series.json', check: checkTimeSeries },
  { id: 'spatiotemporal-validation', tag: 'validation.spatiotemporal', params: {
    time_tolerance_seconds: 60, radius_m: 1500, weighting: 'weights', weights: { a: 1, b: 3, outside: 20 }, artifact: 'json',
  }, artifact: 'matched-pairs.json', check: checkValidation },
  { id: 'conservative-grid-resampling', tag: 'resampling.conservative', artifact: 'resampled-grid.json',
    cases: [{ name: 'grid.json', params: {
      target_epsg: 3857, target_bounds: [1113194.9079327357, 5012341.663847517, 1224514.3987260093, 5160979.444049781],
      target_shape: [5, 7],
    }, check: checkResampling }] },
  { id: 'spatial-ml-attribution', tag: 'geoai.attribution', artifact: 'spatial-ml.json', cases: [
    { name: 'kriging.json', alias: inputName, params: { mode: 'kriging', variogram: 'exponential' }, check: checkKriging },
    { name: 'attribution.json', alias: inputName, params: { mode: 'attribution' }, check: checkAttribution },
  ] },
]

function checkResampling(value, grid) {
  assert(value.source_integral > 0)
  assert(Math.abs(value.source_integral / value.full_source_integral - 1) < 2e-8)
  near(value.target_integral, value.source_integral)
  assert(value.relative_mass_error < 1e-12)
  assert(value.valid_coverage > 0.74 && value.valid_coverage < 0.76)
  if (!grid) return
  assert.equal(grid.epsg, 3857)
  assert.equal(grid.values.length, 5)
  assert.equal(grid.values[0][0], 2)
  assert.equal(grid.values[4][0], null)
  const areas = grid.valid_area_m2.flat()
  const integral = grid.values.flat().reduce((sum, v, i) => sum + v * areas[i], 0)
  near(integral, value.target_integral)
}

function checkKriging(value) {
  assert.equal(value.mode, 'kriging')
  assert.equal(value.variogram.model, 'exponential')
  assert.deepEqual(value.predictions.slice(0, 2).map(({ prediction, variance }) => [prediction, variance]), [[2, 0], [6, 0]])
  assert(value.predictions.slice(2).every(point => point.variance > 0))
}

function checkAttribution(value) {
  assert.equal(value.mode, 'attribution')
  assert.equal(value.cv.folds, 5)
  assert(value.cv.R2 > 0.95 && value.fit.RMSE < 0.7)
  assert.equal(value.feature_importances[0].feature, 'signal')
  const { grid_values: grid, average } = value.pdp.find(({ feature }) => feature === 'signal')
  assert.equal(average.length, grid.length)
  assert(average.every((v, i) => i === 0 || v >= average[i - 1] - 0.1))
  assert(average.at(-1) - average[0] > 25)
}

const qa = { qa_variable: 'quality', bit_offset: 2, bit_width: 2, keep_codes: [1] }
const codec = {
  id: 'cf-qa-scientific-codec', artifact: 'qa-decoded.tif',
  cases: [['sensor.nc', 'netcdf'], ['sensor.h5', 'hdf5']].map(([name, format]) => {
    const selectors = { format, variable: 'temperature', time_slice: 1, crs: 'EPSG:4326' }
    return { name, alias: 'source', params: { ...qa, trial_selection: selectors },
      decode: { ...selectors, target_grid: 'native', level: 'none', codec_params: qa },
      check(value) {
        checkMetrics(value, {
          format, variable: selectors.variable, time_slice: 1, epsg: 4326, scale_factor: 0.25, add_offset: 250.5,
          valid_pixels: 6, shape: [3, 4], geotransform: [7.5, 1, 0, 43.5, 0, -1],
          tile_shape: [64, 64], readback_verified: true, qa,
        })
      } }
  }),
}

function checkSandbox({ durationMs, readback_verified: _verified, ...actual }) {
  assert.deepEqual(actual, sci)
  assert(Number.isInteger(durationMs) && durationMs >= 0)
}

test('five extensions publish from a signed store in a normal offline workbench', { timeout: 300_000 }, async t => {
  const isolated = await exampleWorkspace(t)
  let host
  for (const { id, tag, params, artifact, check, cases = [{ name: inputName, params, check }] } of [...operators, codec]) {
    await t.test(id + ' releases and runs with numerical precision', async () => {
      const example = await loadExample(id)
      const { kind, capability_tags: capabilities } = example.descriptor
      let release
      for (const [index, sample] of cases.entries()) {
        const { name, alias = name, params, decode, check } = sample
        const bytes = await readFile(join(example.directory, name))
        const trial = await trialExample(example, { params, inputs: { [alias]: bytes } })
        assert.equal(trial.passed, true, JSON.stringify(trial))
        assert.equal(trial.executed, true)
        assert.equal(trial.protocol, 'gis.extension.invoke.v1')
        assert.deepEqual(trial.audit, { passed: true, findings: [] })
        checkSandbox(trial.sandbox)
        assert.equal(trial.readback.verified, true)
        assert.deepEqual(trial.readback.result.files, [artifact])
        assert.deepEqual(trial.readback.outputs.map(({ path }) => path).sort(), [artifact, 'result.json'].sort())
        check(trial.readback.result.value)

        if (!release) {
          await assert.rejects(confirmExample(example, trial, isolated.target, { ...approval, confirmed: false }))
          release = await confirmExample(example, trial, isolated.target, approval)
          assert.equal(release.selection.enabled, true)
          assert.equal(release.snapshot.manifest.descriptor.approval.approved_by, approval.approvedBy)
          const signed = JSON.parse(await readFile(join(release.snapshot.snapshotDirectory, 'signature.json'), 'utf8'))
          assert.equal(signed.algorithm, 'Ed25519')
          assert.equal(signed.manifest_sha256, release.manifest_sha256)
          assert.equal((await lstat(join(release.snapshot.snapshotDirectory, 'payload', 'worker.py'))).mode & 0o222, 0)
          host ??= await openWorkbench(isolated, release.publicKey)
          for (const capability of capabilities) {
            const approved = await host.ctx.gisPluginActivation.listApprovedExtensions({ kind, capability })
            assert.deepEqual(approved.map(({ snapshot_id }) => snapshot_id), [release.snapshot_id])
          }
        }

        const inputPath = id + '-' + name
        await writeFile(join(isolated.workspace, inputPath), bytes)
        const outputDir = id + '-results-' + index
        const identity = { snapshot_id: release.snapshot_id, expected_manifest_sha256: release.manifest_sha256 }
        const run = decode ? host.decode : host.runOperator
        const selectors = decode ? { ...decode, codec_extension_id: id, input_path: inputPath }
          : { capability_tag: tag, params, inputs: { [alias]: inputPath } }
        const request = { ...identity, ...selectors, output_dir: outputDir }
        const badPin = await run({ ...request, expected_manifest_sha256: '0'.repeat(64) })
        assert.equal(badPin.isError, true)
        assert.match(JSON.stringify(badPin.content), /EXTENSION_MANIFEST_MISMATCH/u)
        await assert.rejects(lstat(join(isolated.workspace, outputDir)), { code: 'ENOENT' })
        const reply = await run(request)
        assert.equal(reply.isError, false, JSON.stringify(reply))
        const result = reply.value
        assert.equal(result.extension_id, id)
        assert.equal(result.snapshot_id, release.snapshot_id)
        assert.equal(result.manifest_sha256, release.manifest_sha256)
        assert.equal(result.image, 'sci')
        assert.equal(result.sandbox.readback_verified, true)
        checkSandbox(result.sandbox)
        const path = outputDir + '/' + artifact
        const output = await readFile(join(isolated.workspace, path))
        const digest = sha256(output)
        assert.deepEqual(result.files, [{ path, size_bytes: output.length, sha256: digest }])
        assert.equal(trial.readback.outputs.find(file => file.path === artifact).sha256, digest)
        assert.deepEqual(JSON.parse(await readFile(join(isolated.workspace, outputDir, 'result.json'), 'utf8')),
          trial.readback.result)
        assert.deepEqual(result.value, trial.readback.result.value)
        if (decode) {
          assert.equal(result.format, decode.format)
          assert.equal(result.value.source_sha256, sha256(bytes))
          assert.deepEqual(output.subarray(0, 4), Buffer.from([73, 73, 42, 0]))
        } else {
          check(result.value, JSON.parse(output))
        }
      }
    })
  }
  if (host) {
    for (const [kind, expected] of [['operator', operators.map(({ id }) => id).sort()], ['codec', [codec.id]]]) {
      const approved = await host.ctx.gisPluginActivation.listApprovedExtensions({ kind })
      assert.deepEqual(approved.map(({ extension_id }) => extension_id), expected)
    }
  }
})
