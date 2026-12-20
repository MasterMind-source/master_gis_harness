/** Host-only readback of independently identified GeoAI publications. */
import { evaluateStatic, SandboxError } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { extname, isAbsolute } from 'node:path'
import { z } from 'zod'

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const reference = z.strictObject({
  path: z.string().max(240).regex(/^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/),
  sha256: digest,
})
const visionTask = z.enum(['object_detection', 'semantic_segmentation', 'change_detection'])
const task = z.union([visionTask, z.literal('tabular_spatial_ml')])
const request = z.strictObject({
  task, root: z.string().refine(isAbsolute), model: reference, metrics: reference.optional(),
})
const report = z.strictObject({ status: z.literal('PASS'), modelSha256: digest })
const onnx = report.extend({ format: z.literal('onnx'), check: z.literal('onnx_structure') })
const positive = z.int().positive()
const result = z.union([
  onnx.extend({
    inference: z.literal('CPU_ZERO_INPUT'), onnxruntime: z.string().max(64),
    inputCount: z.int().nonnegative(), outputShapes: z.array(z.array(positive).max(16)).min(1).max(256),
  }),
  onnx.extend({ inference: z.literal('UNAVAILABLE') }),
  report.extend({
    format: z.literal('safetensors'), check: z.literal('named_tensors'), tensorCount: positive.max(4096),
    tensorSchemaSha256: digest,
  }),
  report.extend({ format: z.literal('json'), check: z.literal('vision_metrics'), visionTask, steps: positive.max(100000) }),
  report.extend({
    format: z.literal('json'), check: z.literal('tabular_readback'),
    modelKind: z.enum(['linear_binary', 'constant', 'logistic-regression', 'ridge-regression']),
    prediction: z.union([z.number(), z.string().min(1).max(256)]),
    metricsSha256: digest.optional(),
    spatialMetrics: z.strictObject({ folds: z.int().min(0).max(64), validationRows: positive, testRows: positive }).optional(),
  }),
])

/**
 * Inspect a published GeoAI artifact offline without granting a model-facing tool.
 * @param input - Approved root, task and independently retained file identities.
 * @param signal - Host cancellation, including the enclosing workflow deadline.
 * @returns Digest-bound structural checks and available numeric readback. Task accuracy needs labeled evaluation.
 */
export async function evaluatePublishedArtifact(input: z.input<typeof request>, signal: AbortSignal):
Promise<z.output<typeof result> & { task: z.output<typeof request>['task'] }> {
  const { task, root, model, metrics } = request.parse(input)
  const format = extname(model.path).slice(1)
  if (task === 'tabular_spatial_ml' ? format !== 'json' || metrics && extname(metrics.path) !== '.json'
    : !['onnx', 'safetensors', 'json'].includes(format) || metrics) {
    throw new SandboxError('UNSUPPORTED_ARTIFACT')
  }
  const answer = result.safeParse(await evaluateStatic({ root, model, ...(metrics ? { metrics } : {}) }, signal))
  if (!answer.success || answer.data.format !== format || answer.data.modelSha256 !== model.sha256 ||
    (answer.data.check === 'vision_metrics' && answer.data.visionTask !== task) ||
    (answer.data.check === 'tabular_readback' && (task !== 'tabular_spatial_ml' ||
      answer.data.metricsSha256 !== metrics?.sha256 || Boolean(answer.data.spatialMetrics) !== Boolean(metrics)))) {
    throw new SandboxError('OUTPUT_QC_FAILED')
  }
  return { task, ...answer.data }
}
