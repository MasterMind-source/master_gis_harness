/** Host-only static inspection and geographic test scoring of digest-bound GeoAI publications. */
import { evaluateStatic, SandboxError } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { basename, extname, isAbsolute } from 'node:path'
import { z } from 'zod'

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const reference = z.strictObject({
  path: z.string().max(240).regex(/^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/),
  sha256: digest,
})
const visionTask = z.enum(['object_detection', 'semantic_segmentation', 'change_detection'])
const task = z.union([visionTask, z.literal('tabular_spatial_ml'), z.literal('continuous_regression')])
const request = z.strictObject({
  operation: z.literal('staticCheck').optional(), task, root: z.string().refine(isAbsolute),
  model: reference, metrics: reference.optional(),
})
const report = z.strictObject({
  status: z.literal('PASS'), modelSha256: digest, evaluationMode: z.literal('static_only'),
})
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
    spatialMetrics: z.strictObject({ folds: z.int().min(0).max(64), validationRows: positive, testRows: positive.optional() }).optional(),
  }),
])

/**
 * Inspect a published GeoAI artifact offline without granting a model-facing tool.
 * @param input - Approved root, task and independently retained file identities.
 * @param signal - Host cancellation, including the enclosing workflow deadline.
 * @returns Digest-bound structural checks and available numeric readback. Task accuracy needs labeled evaluation.
 */
export async function staticCheck(input: z.input<typeof request>, signal: AbortSignal):
Promise<z.output<typeof result> & { task: z.output<typeof request>['task'] }> {
  const { task, root, model, metrics } = request.parse(input)
  const format = extname(model.path).slice(1)
  if (task === 'tabular_spatial_ml' ? format !== 'json' || metrics && extname(metrics.path) !== '.json'
    : !['onnx', 'safetensors', 'json'].includes(format) || metrics) {
    throw new SandboxError('UNSUPPORTED_ARTIFACT')
  }
  const wire = { operation: 'staticCheck', root, model, ...(metrics ? { metrics } : {}) }
  const answer = result.safeParse(await evaluateStatic(wire, signal))
  if (!answer.success || answer.data.format !== format || answer.data.modelSha256 !== model.sha256 ||
    (answer.data.check === 'vision_metrics' && answer.data.visionTask !== task) ||
    (answer.data.check === 'tabular_readback' && (task !== 'tabular_spatial_ml' ||
      answer.data.metricsSha256 !== metrics?.sha256 || Boolean(answer.data.spatialMetrics) !== Boolean(metrics)))) {
    throw new SandboxError('OUTPUT_QC_FAILED')
  }
  return { task, ...answer.data }
}

const unit = z.string().min(1).max(64).regex(/^[^\p{C}]+$/u).refine(value => value.trim() === value)
const tabular = z.literal('tabular_spatial_ml')
const discrete = z.enum(['semantic_segmentation', 'change_detection'])
const detection = z.literal('object_detection')
const confidence = z.number().min(0.001).max(1)
const continuous = z.literal('continuous_regression')
const common = { root: z.string().refine(isAbsolute), model: reference }
const splitBinding = z.object({ holdout: z.object({ split: reference }) })
const tableFiles = z.strictObject({ split: reference, features: reference, labels: reference, metrics: reference.optional() })
const imageFiles = z.strictObject({
  split: reference, rasters: reference, labels: reference, mask: reference, windows: reference,
})
const scoreRequest = z.union([
  z.strictObject({ ...common, task: tabular, objective: z.literal('classification'), unit: z.literal('1'), holdout: tableFiles }),
  z.strictObject({ ...common, task: tabular, objective: z.literal('regression'), unit, holdout: tableFiles }),
  z.strictObject({ ...common, task: detection, unit: z.literal('1'), manifest: reference, confidence,
    holdout: z.strictObject({ split: reference, test: reference.extend({ path: z.literal('test') }) }) }),
  z.strictObject({ ...common, task: discrete, unit: z.literal('1'), manifest: reference, holdout: imageFiles }),
  z.strictObject({ ...common, task: continuous, unit, manifest: reference, holdout: imageFiles }),
])

const scored = z.strictObject({
  evaluationMode: z.literal('holdout_scored'), status: z.literal('PASS'), modelSha256: digest, unit,
  splitSha256: digest, holdoutSha256: z.record(z.string(), digest),
})
const tableScore = scored.extend({
  task: tabular, format: z.literal('json'), sampleCount: positive, spatialLeakageDelta: z.number().optional(),
})
const imageScore = scored.extend({ format: z.literal('onnx'), manifestSha256: digest, uniqueValidPixels: positive })
const probability = z.number().min(0).max(1)
const errors = z.strictObject({ rmse: z.number().nonnegative(), bias: z.number(), ubrmse: z.number().nonnegative() })
const correlated = {
  pearsonRStatus: z.literal('ok'), metrics: errors.extend({ pearsonR: z.number().min(-1).max(1) }),
}
const undefinedCorrelation = {
  pearsonRStatus: z.enum(['zero_variance_target', 'zero_variance_prediction', 'insufficient_samples']), metrics: errors,
}
const regression = tableScore.extend({ objective: z.literal('regression') })
const pixels = imageScore.extend({ task: continuous, provider: z.tuple([z.literal('CPUExecutionProvider')]) })
const pixelErrors = errors.extend({ mae: z.number().nonnegative(), r2: z.number().max(1).nullable() })
const classLabel = z.union([z.int(), z.string().regex(/^(?: |[^\p{C}\p{Z}]){1,256}$/u)])
const classification = tableScore.extend({
  objective: z.literal('classification'), unit: z.literal('1'),
  metrics: z.strictObject({ accuracy: probability, macroF1: probability }),
  confusion: z.strictObject({
    labels: z.array(classLabel).min(1).max(512),
    matrix: z.array(z.array(z.int().nonnegative()).min(1).max(512)).min(1).max(512),
  }),
}).refine(({ confusion: { labels, matrix }, sampleCount, metrics }) => {
  if (new Set(labels).size !== labels.length || labels.some(label => typeof label !== typeof labels[0]) ||
    matrix.length !== labels.length || matrix.some(row => row.length !== labels.length)) return false
  let total = 0
  let hits = 0
  for (const [actual, row] of matrix.entries()) {
    for (const [predicted, count] of row.entries()) {
      total += count
      if (actual === predicted) hits += count
    }
  }
  return total === sampleCount && hits / sampleCount === metrics.accuracy
})
const scoreResult = z.union([
  regression.extend(correlated), regression.extend(undefinedCorrelation),
  pixels.extend({ ...correlated, metrics: pixelErrors.extend({ pearsonR: z.number().min(-1).max(1) }) }),
  pixels.extend({ ...undefinedCorrelation, metrics: pixelErrors }),
  classification,
  scored.extend({
    task: detection, unit: z.literal('1'), format: z.literal('onnx'), manifestSha256: digest, confidence,
    status: z.enum(['PASS', 'BLOCKED']), provider: z.tuple([z.literal('CPUExecutionProvider')]),
    matched: z.int().nonnegative(), missed: z.int().nonnegative(),
    metrics: z.strictObject({ mAP50: probability, mAP50_95: probability, centerP95Px: z.number().nonnegative().nullable() }),
  }).refine(value => value.matched + value.missed > 0 &&
    (value.matched === 0) === (value.metrics.centerP95Px === null) && (value.matched > 0 || value.status === 'BLOCKED')),
  imageScore.extend({ task: discrete, unit: z.literal('1'), metrics: z.strictObject({ miou: probability, f1: probability }) }),
]).refine((value) => {
  if (!('pearsonRStatus' in value)) return true
  const count = 'sampleCount' in value ? value.sampleCount : value.uniqueValidPixels
  return (count === 1) === (value.pearsonRStatus === 'insufficient_samples') &&
    (value.task !== 'continuous_regression' || (value.metrics.r2 === null) ===
      (value.pearsonRStatus === 'zero_variance_target' || value.pearsonRStatus === 'insufficient_samples'))
})

/**
 * File references share one trusted root. Retain the exact split JSON bytes used for training.
 * Vision requires the published manifest reference with the digest retained from the training receipt.
 * Tabular X[N,F] and y[N] follow split.test and model.features order. Include metrics only for paired CV.
 * YOLO11 takes a validation-selected confidence and a frozen test directory with one scene, truth and RGB PNGs.
 * Pixel tasks take graph-ready raster tiles [N,C,H,W], aligned labels and binary validity masks [N,H,W],
 * and JSON windows [{id,row,col}] with source pixel offsets. Mask out padding and nodata.
 * The graph returns [1,C,H,W] class logits or [1,1,H,W] values in the declared unit.
 * For overlap use the first valid prediction by scene, row, column and manifest order. Valid labels must agree.
 */
export type HoldoutRequest = z.input<typeof scoreRequest>

/** Detection retains the evaluator's accuracy verdict, including BLOCKED. Undefined correlation has no numeric entry. */
export type HoldoutScore = z.output<typeof scoreResult>

/**
 * Score an independently frozen test split once model selection is complete.
 * @param input - Digest-bound test arrays, geographic split, model and physical unit. Use 1 for classes.
 * @param signal - Cancellation of the governed CPU evaluation.
 * @returns Scores bound to every requested digest. Static readback and weights alone cannot establish accuracy.
 */
export async function scoreHoldout(input: HoldoutRequest, signal: AbortSignal): Promise<HoldoutScore> {
  const checked = scoreRequest.safeParse(input)
  if (!checked.success) {
    if (!splitBinding.safeParse(input).success ||
      (input.task !== 'tabular_spatial_ml' && !reference.safeParse(input.manifest).success)) {
      throw new SandboxError('SPLIT_MISMATCH')
    }
    throw checked.error
  }
  const parsed = checked.data
  const { model, task, holdout } = parsed
  const table = task === 'tabular_spatial_ml'
  const format = extname(model.path)
  if (!table && format === '.safetensors') throw new SandboxError('VISION_GRAPH_REQUIRED')
  if (format !== (table ? '.json' : '.onnx') || (task === 'object_detection' && basename(model.path) !== 'model.onnx')) {
    throw new SandboxError('UNSUPPORTED_ARTIFACT')
  }
  const paths = new Set([model.path])
  const files = Object.entries(holdout)
    .filter((entry): entry is [string, z.output<typeof reference>] => entry[1] !== undefined)
  for (const [key, file] of files) {
    if (key === 'test') continue
    const suffix = extname(file.path)
    const metadata = ['split', 'windows', 'metrics'].includes(key)
    if (paths.has(file.path) || (metadata ? suffix !== '.json' : suffix !== '.npy' && !(table && suffix === '.json'))) {
      throw new SandboxError('UNSUPPORTED_ARTIFACT')
    }
    paths.add(file.path)
  }
  if (!table && (paths.has(parsed.manifest.path) || extname(parsed.manifest.path) !== '.json')) {
    throw new SandboxError('UNSUPPORTED_ARTIFACT')
  }
  // The governed evaluator forwards the full request and adds its RAM grant.
  const wire = { operation: 'scoreHoldout', ...parsed }
  const raw = await evaluateStatic(wire, signal)
  if (raw && typeof raw === 'object' && 'evaluationMode' in raw && raw.evaluationMode === 'holdout_scored' &&
    (!('splitSha256' in raw) || raw.splitSha256 !== holdout.split.sha256)) {
    throw new SandboxError('SPLIT_MISMATCH')
  }
  const answer = scoreResult.safeParse(raw)
  if (!answer.success) throw new SandboxError('OUTPUT_QC_FAILED')
  const value = answer.data
  if (value.task !== task || value.unit !== parsed.unit || value.modelSha256 !== model.sha256 ||
    (task === 'object_detection' && (!('confidence' in value) || value.confidence !== parsed.confidence)) ||
    (!table && (value.format !== 'onnx' || value.manifestSha256 !== parsed.manifest.sha256)) ||
    Object.keys(value.holdoutSha256).length !== files.length ||
    files.some(([key, file]) => value.holdoutSha256[key] !== file.sha256) ||
    (table && (value.task !== 'tabular_spatial_ml' || parsed.objective !== value.objective ||
      Boolean(holdout.metrics) !== (value.spatialLeakageDelta !== undefined)))) {
    throw new SandboxError('OUTPUT_QC_FAILED')
  }
  return value
}

/**
 * Dispatch published artifacts through the trainer entry. Omitting operation selects static inspection.
 * @param input - Static artifact references or an explicit geographic scoring request.
 * @param signal - Cancellation of the governed evaluation.
 * @returns A report for the requested mode only.
 */
export async function evaluatePublishedArtifact(
  input: z.input<typeof request> | (HoldoutRequest & { operation: 'scoreHoldout' }), signal: AbortSignal,
): Promise<Awaited<ReturnType<typeof staticCheck>> | HoldoutScore> {
  if (input.operation === 'scoreHoldout') {
    const { operation: _operation, ...score } = input
    return scoreHoldout(score, signal)
  }
  return staticCheck(input, signal)
}
