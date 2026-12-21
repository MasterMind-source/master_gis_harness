/** GeoAI task and publication identity checks outside the evaluator container. */
import { beforeEach, expect, it, vi } from 'vitest'
import { evaluateStatic } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { evaluatePublishedArtifact, scoreHoldout, staticCheck } from '../src/evaluation.ts'

vi.mock('@deepseek-ai/dsh-gis-sandbox-runner', async importOriginal => ({
  ...await importOriginal<typeof import('@deepseek-ai/dsh-gis-sandbox-runner')>(),
  evaluateStatic: vi.fn(),
}))

const model = { path: 'published/model.safetensors', sha256: 'a'.repeat(64) }
const request = { root: '/private/run', task: 'semantic_segmentation', model } as const
const signal = new AbortController().signal
const response = {
  format: 'safetensors', status: 'PASS', evaluationMode: 'static_only', modelSha256: model.sha256, check: 'named_tensors',
  tensorCount: 319, tensorSchemaSha256: 'b'.repeat(64),
}
beforeEach(() => vi.mocked(evaluateStatic).mockReset())

it('binds a named-tensor report to the requested family and publication', async () => {
  vi.mocked(evaluateStatic).mockResolvedValue(response)
  await expect(evaluatePublishedArtifact(request, signal)).resolves.toEqual({ task: request.task, ...response })
  expect(evaluateStatic).toHaveBeenCalledExactlyOnceWith({ operation: 'staticCheck', root: request.root, model }, signal)
})

it.each(['pkl', 'pickle', 'joblib', 'pt', 'pth'])('refuses a vision model supplied as .%s', async (extension) => {
  await expect(evaluatePublishedArtifact({ ...request, model: { ...model, path: 'model.' + extension } }, signal))
    .rejects.toMatchObject({ code: 'UNSUPPORTED_ARTIFACT' })
  expect(evaluateStatic).not.toHaveBeenCalled()
})

it.each([{ modelSha256: 'c'.repeat(64) }, { tensorCount: 0 }, { metricsSha256: 'c'.repeat(64) }])(
  'refuses an ill-formed or unbound worker report %#', async (patch) => {
    vi.mocked(evaluateStatic).mockResolvedValue({ ...response, ...patch })
    await expect(evaluatePublishedArtifact(request, signal)).rejects.toMatchObject({ code: 'OUTPUT_QC_FAILED' })
  })

it('preserves the structural-only status when ONNX Runtime is unavailable', async () => {
  vi.mocked(evaluateStatic).mockResolvedValue({
    format: 'onnx', status: 'PASS', evaluationMode: 'static_only', modelSha256: model.sha256, check: 'onnx_structure', inference: 'UNAVAILABLE',
  })
  await expect(evaluatePublishedArtifact({
    ...request, task: 'object_detection', model: { ...model, path: 'model.onnx' },
  }, signal)).resolves.toMatchObject({ inference: 'UNAVAILABLE' })
})

it('requires both the metrics digest and validated spatial metrics in a tabular readback', async () => {
  const metrics = { path: 'eval/tabular-metrics.json', sha256: 'd'.repeat(64) }
  const tabular = {
    ...request, task: 'tabular_spatial_ml', model: { ...model, path: 'checkpoints/tabular-model.json' }, metrics,
  } as const
  const reply = {
    format: 'json', status: 'PASS', evaluationMode: 'static_only', modelSha256: model.sha256, check: 'tabular_readback',
    modelKind: 'ridge-regression', prediction: 1.25,
  }
  vi.mocked(evaluateStatic).mockResolvedValueOnce({ ...reply, metricsSha256: metrics.sha256 })
    .mockResolvedValueOnce({ ...reply, metricsSha256: 'e'.repeat(64),
      spatialMetrics: { folds: 3, validationRows: 6 } })
    .mockResolvedValueOnce({ ...reply, metricsSha256: metrics.sha256,
      spatialMetrics: { folds: 3, validationRows: 6 } })
  await expect(evaluatePublishedArtifact(tabular, signal)).rejects.toMatchObject({ code: 'OUTPUT_QC_FAILED' })
  await expect(evaluatePublishedArtifact(tabular, signal)).rejects.toMatchObject({ code: 'OUTPUT_QC_FAILED' })
  await expect(evaluatePublishedArtifact(tabular, signal)).resolves.toMatchObject({
    metricsSha256: metrics.sha256, prediction: 1.25, spatialMetrics: { folds: 3, validationRows: 6 },
  })
})

it('admits metrics-only JSON for its reported vision family', async () => {
  const input = { ...request, model: { ...model, path: 'result.json' } }
  const report = {
    status: 'PASS', evaluationMode: 'static_only', format: 'json', check: 'vision_metrics', modelSha256: model.sha256,
    visionTask: 'semantic_segmentation', steps: 1,
  }
  vi.mocked(evaluateStatic).mockResolvedValueOnce({ ...report, visionTask: 'change_detection' })
    .mockResolvedValueOnce(report)
  await expect(evaluatePublishedArtifact(input, signal)).rejects.toMatchObject({ code: 'OUTPUT_QC_FAILED' })
  await expect(evaluatePublishedArtifact(input, signal)).resolves.toMatchObject({ check: 'vision_metrics', steps: 1 })
})

const ref = (path: string, char: string) => ({ path, sha256: char.repeat(64) })
const split = ref('split.json', '1')
const labels = ref('labels.npy', '2')
const table = {
  root: request.root, model: ref('model.json', '3'), task: 'tabular_spatial_ml', objective: 'regression', unit: 'm',
  holdout: { split, labels, features: ref('features.json', '4'), metrics: ref('cv.json', '5') },
} as const
const vision = {
  root: request.root, model: ref('model.onnx', '6'), manifest: ref('published/manifest.json', 'b'), task: 'continuous_regression', unit: 'K',
  holdout: { split, labels, rasters: ref('tiles.npy', '7'), mask: ref('mask.npy', '8'), windows: ref('windows.json', '9') },
} as const
const hashes = (files: Record<string, typeof model>) =>
  Object.fromEntries(Object.entries(files).map(([role, file]) => [role, file.sha256]))
const errors = { rmse: 5, bias: -3, ubrmse: 4 }
const scored = {
  status: 'PASS', evaluationMode: 'holdout_scored', format: 'json', task: table.task, objective: table.objective,
  splitSha256: split.sha256, modelSha256: table.model.sha256, holdoutSha256: hashes(table.holdout), unit: table.unit, sampleCount: 7,
  pearsonRStatus: 'ok', metrics: { ...errors, pearsonR: -0.34 }, spatialLeakageDelta: 0.2,
}
const pixels = {
  status: 'PASS', evaluationMode: 'holdout_scored', format: 'onnx', task: vision.task,
  splitSha256: split.sha256, manifestSha256: vision.manifest.sha256,
  modelSha256: vision.model.sha256, holdoutSha256: hashes(vision.holdout), unit: vision.unit, uniqueValidPixels: 8,
  pearsonRStatus: 'zero_variance_target', metrics: errors,
}

it('dispatches a digest-bound test separately from static inspection through the trainer entry', async () => {
  const wire = { operation: 'scoreHoldout', ...table } as const
  vi.mocked(evaluateStatic).mockResolvedValueOnce(scored).mockResolvedValueOnce(response).mockResolvedValueOnce(scored)
  await expect(evaluatePublishedArtifact(wire, signal)).resolves.toEqual(scored)
  expect(evaluateStatic).toHaveBeenCalledExactlyOnceWith(wire, signal)
  await expect(scoreHoldout(table, signal)).rejects.toMatchObject({ code: 'OUTPUT_QC_FAILED' })
  await expect(staticCheck(request, signal)).rejects.toMatchObject({ code: 'OUTPUT_QC_FAILED' })
})

it.each(['zero_variance_target', 'zero_variance_prediction', 'insufficient_samples'])(
  'omits correlation when the status is %s', async (pearsonRStatus) => {
    const value = { ...pixels, pearsonRStatus, uniqueValidPixels: pearsonRStatus === 'insufficient_samples' ? 1 : 8 }
    vi.mocked(evaluateStatic).mockResolvedValueOnce(value)
    const report = await scoreHoldout(vision, signal)
    expect(report).toEqual(value)
    expect(report.metrics).not.toHaveProperty('pearsonR')
  })

it.each([
  { metrics: { ...errors, pearsonR: null } }, { metrics: errors }, { metrics: { ...errors, pearsonR: 2 } },
  { metrics: { ...scored.metrics, bias: Infinity } }, { metrics: { ...scored.metrics, rmse: -1 } },
  { sampleCount: 1 }, { sampleCount: 0 }, { unit: 'cm' }, { unit: '' }, { evaluationMode: 'static_only' },
  { pearsonRStatus: 'zero_variance_prediction' }, { spatialLeakageDelta: null }, { spatialLeakageDelta: undefined },
  { holdoutSha256: { ...scored.holdoutSha256, split: model.sha256 } }, { modelSha256: model.sha256 },
  { objective: 'classification' }, { task: 'continuous_regression' }, { check: 'tabular_readback' },
])('refuses an inconsistent holdout report %#', async (patch) => {
  vi.mocked(evaluateStatic).mockResolvedValue({ ...scored, ...patch })
  await expect(scoreHoldout(table, signal)).rejects.toMatchObject({ code: 'OUTPUT_QC_FAILED' })
})

it('rejects a replacement split even when the evaluator echoes every replacement asset digest', async () => {
  const replacement = ref('split-150m.json', 'a')
  for (const [swapped, report] of [
    [{ ...table, holdout: { ...table.holdout, split: replacement } }, scored],
    [{ ...vision, holdout: { ...vision.holdout, split: replacement } }, pixels],
  ] as const) {
    for (const splitSha256 of [split.sha256, undefined]) {
      vi.mocked(evaluateStatic).mockResolvedValue({ ...report, splitSha256, holdoutSha256: hashes(swapped.holdout) })
      await expect(scoreHoldout(swapped, signal))
        .rejects.toMatchObject({ code: 'SPLIT_MISMATCH' })
    }
  }
})

it('requires the vision training manifest and binds its digest to the returned score', async () => {
  await expect(scoreHoldout({ ...vision, manifest: { path: 'manifest.json', sha256: '' } }, signal))
    .rejects.toMatchObject({ code: 'SPLIT_MISMATCH' })
  expect(evaluateStatic).not.toHaveBeenCalled()
  vi.mocked(evaluateStatic).mockResolvedValue({ ...pixels, manifestSha256: model.sha256 })
  await expect(scoreHoldout(vision, signal)).rejects.toMatchObject({ code: 'OUTPUT_QC_FAILED' })
})

it('requires a graph and distinct inert holdout files before launch', async () => {
  await expect(scoreHoldout({ ...vision, model }, signal)).rejects.toMatchObject({ code: 'VISION_GRAPH_REQUIRED' })
  for (const path of ['features.pt', 'features.npz', 'features.pkl', 'features.joblib', 'labels.npy']) {
    await expect(scoreHoldout({ ...table, holdout: { ...table.holdout, features: ref(path, 'a') } }, signal))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_ARTIFACT' })
  }
  await expect(scoreHoldout({ ...table, holdout: { ...table.holdout, ...{ loader: 'unsafe' } } }, signal)).rejects.toThrow()
  expect(evaluateStatic).not.toHaveBeenCalled()
})

it.each(['change_detection', 'semantic_segmentation'] as const)('accepts discrete pixel metrics for %s', async (task) => {
  const input = { ...vision, task, unit: '1' } as const
  const { pearsonRStatus: _status, ...common } = pixels
  const reply = { ...common, task: input.task, unit: input.unit, metrics: { miou: 0.5, f1: 0.7 } }
  vi.mocked(evaluateStatic).mockResolvedValueOnce(reply).mockResolvedValueOnce({ ...reply, uniqueValidPixels: 0 })
  await expect(scoreHoldout(input, signal)).resolves.toEqual(reply)
  await expect(scoreHoldout(input, signal)).rejects.toMatchObject({ code: 'OUTPUT_QC_FAILED' })
})

it('accepts a continuous pixel score with finite Pearson R in the declared unit', async () => {
  const value = { ...pixels, pearsonRStatus: 'ok', metrics: { ...errors, pearsonR: 0.8 } }
  vi.mocked(evaluateStatic).mockResolvedValueOnce(value)
    .mockResolvedValueOnce({ ...value, metrics: { ...value.metrics, pearsonR: null } })
  await expect(scoreHoldout(vision, signal)).resolves.toEqual(value)
  await expect(scoreHoldout(vision, signal)).rejects.toMatchObject({ code: 'OUTPUT_QC_FAILED' })
})

it('accepts full classification metrics and binds confusion to sample count and accuracy', async () => {
  const { metrics: _cv, ...holdout } = table.holdout
  const input = { ...table, holdout, unit: '1', objective: 'classification' } as const
  const reply = {
    status: 'PASS', evaluationMode: 'holdout_scored', format: 'json', modelSha256: table.model.sha256,
    splitSha256: split.sha256, task: table.task, unit: '1', objective: 'classification', holdoutSha256: hashes(holdout),
    sampleCount: 4, metrics: { accuracy: 0.75, macroF1: (2 / 3 + 4 / 5) / 2 },
    confusion: { labels: ['dry', 'wet'], matrix: [[1, 0], [1, 2]] },
  }
  vi.mocked(evaluateStatic).mockResolvedValueOnce(reply)
  await expect(scoreHoldout(input, signal)).resolves.toEqual(reply)
  for (const invalid of [
    { spatialLeakageDelta: 0.3 }, { metrics: { macroF1: 1 } }, { sampleCount: 5 },
    { metrics: { ...reply.metrics, accuracy: 1 } }, { confusion: { ...reply.confusion, matrix: [[1], [1, 2]] } },
  ]) {
    vi.mocked(evaluateStatic).mockResolvedValueOnce({ ...reply, ...invalid })
    await expect(scoreHoldout(input, signal)).rejects.toMatchObject({ code: 'OUTPUT_QC_FAILED' })
  }
})
