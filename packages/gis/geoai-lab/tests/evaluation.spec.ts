/** GeoAI task and publication identity checks outside the evaluator container. */
import { beforeEach, expect, it, vi } from 'vitest'
import { evaluateStatic } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { evaluatePublishedArtifact } from '../src/evaluation.ts'

vi.mock('@deepseek-ai/dsh-gis-sandbox-runner', async importOriginal => ({
  ...await importOriginal<typeof import('@deepseek-ai/dsh-gis-sandbox-runner')>(),
  evaluateStatic: vi.fn(),
}))

const model = { path: 'published/model.safetensors', sha256: 'a'.repeat(64) }
const request = { root: '/private/run', task: 'semantic_segmentation', model } as const
const signal = new AbortController().signal
const response = {
  format: 'safetensors', status: 'PASS', modelSha256: model.sha256, check: 'named_tensors',
  tensorCount: 319, tensorSchemaSha256: 'b'.repeat(64),
}
beforeEach(() => vi.mocked(evaluateStatic).mockReset())

it('binds a named-tensor report to the requested family and publication', async () => {
  vi.mocked(evaluateStatic).mockResolvedValue(response)
  await expect(evaluatePublishedArtifact(request, signal)).resolves.toEqual({ task: request.task, ...response })
  expect(evaluateStatic).toHaveBeenCalledExactlyOnceWith({ root: request.root, model }, signal)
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
    format: 'onnx', status: 'PASS', modelSha256: model.sha256, check: 'onnx_structure', inference: 'UNAVAILABLE',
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
    format: 'json', status: 'PASS', modelSha256: model.sha256, check: 'tabular_readback',
    modelKind: 'ridge-regression', prediction: 1.25,
  }
  vi.mocked(evaluateStatic).mockResolvedValueOnce({ ...reply, metricsSha256: metrics.sha256 })
    .mockResolvedValueOnce({ ...reply, metricsSha256: 'e'.repeat(64),
      spatialMetrics: { folds: 3, validationRows: 6, testRows: 6 } })
    .mockResolvedValueOnce({ ...reply, metricsSha256: metrics.sha256,
      spatialMetrics: { folds: 3, validationRows: 6, testRows: 6 } })
  await expect(evaluatePublishedArtifact(tabular, signal)).rejects.toMatchObject({ code: 'OUTPUT_QC_FAILED' })
  await expect(evaluatePublishedArtifact(tabular, signal)).rejects.toMatchObject({ code: 'OUTPUT_QC_FAILED' })
  await expect(evaluatePublishedArtifact(tabular, signal)).resolves.toMatchObject({ metricsSha256: metrics.sha256, prediction: 1.25 })
})

it('admits metrics-only JSON for its reported vision family', async () => {
  const input = { ...request, model: { ...model, path: 'result.json' } }
  const report = {
    status: 'PASS', format: 'json', check: 'vision_metrics', modelSha256: model.sha256,
    visionTask: 'semantic_segmentation', steps: 1,
  }
  vi.mocked(evaluateStatic).mockResolvedValueOnce({ ...report, visionTask: 'change_detection' })
    .mockResolvedValueOnce(report)
  await expect(evaluatePublishedArtifact(input, signal)).rejects.toMatchObject({ code: 'OUTPUT_QC_FAILED' })
  await expect(evaluatePublishedArtifact(input, signal)).resolves.toMatchObject({ check: 'vision_metrics', steps: 1 })
})
