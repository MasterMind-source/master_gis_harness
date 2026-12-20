/** Spatial classification and regression experiment planning. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-gis-sandbox-runner/hardware-advisor'
import schema from '@deepseek-ai/schemastery'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { cpuScript, parsePlanRequest, planHardware, planOutput,
  scaffoldFields, scaffoldParameters, spatialSettings } from './planning.ts'
import { normalizeSource, sourceRequest, sourceSpec, verifyPlanSource } from './decoded-source.ts'
import { plannedSandbox, scienceFields, scienceParameters } from './science.ts'

/** Canonical Tabular ML plugin. */
export const name = 'gis-geoai-tabular-ml'
/** Tools are registered in the active agent scope. */
export const inject = ['tools']

/** The tabular guide takes no deployment settings. */
export interface Config {}
/** Empty settings schema. */
export const Config: schema<Config> = schema.object({})

/** Unitless experiment metadata for a workflow that requests a tabular plan. */
export const workflowContract = {
  toolName: 'geoai.scaffold_tabular', contractVersion: '1', inputs: [],
  outputs: [{ name: 'plan', dataType: 'geoai-tabular-plan', crsPolicy: 'not_spatial', unitPolicy: 'unitless' }],
  sideEffects: 'read_only', authScope: 'session_tool', resourceClass: 'standard', idempotent: true,
} as const

const taskType = z.enum(['classification', 'regression'])
const column = z.string().trim().min(1).max(128).regex(/^[\p{L}\p{N}_][\p{L}\p{N}_. -]*$/u)
const estimator = z.enum(['baseline', 'scikit-learn'])
const tabularRequest = z.strictObject({
  ...scaffoldFields,
  ...scienceFields,
  inputPath: sourceRequest.optional(),
  coordinates: z.strictObject({ x: column, y: column, crs: z.string().min(1).max(128) }).optional(),
  task: taskType,
  estimator: estimator.optional(),
  folds: z.int().min(2).max(10).optional(),
  exportFormat: z.literal('json').optional(),
  target: column,
  features: z.array(column).min(1).max(128),
}).superRefine(({ target, features }, ctx) => {
  if (new Set(features).size !== features.length || features.includes(target)) {
    ctx.addIssue({ code: 'custom', path: ['features'], message: 'Use unique feature columns and exclude the target.' })
  }
})
const evaluation = {
  classification: { baseline: 'majority-class', metrics: ['Macro F1', 'Per-class recall', 'Confusion matrix'] },
  regression: { baseline: 'train-mean', metrics: ['MAE', 'RMSE', 'Mean bias'] },
} as const

/**
 * Register the tabular planning tool for this scope.
 * @param ctx - Tool registry supplied by the profile.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'geoai.scaffold_tabular',
    description: 'Generate a CPU spatial classification or regression script with block holdouts, optional spatial cross-validation and JSON model export. For approved tabular operators, use gis_extension_run_operator with capability_tag geoai.tabular_ml.',
    parameters: {
      ...scaffoldParameters,
      ...scienceParameters,
      inputPath: { ...sourceSpec, description: 'Asset JSON, GeoParquet, or Parquet path or gis_format_decode reference.' },
      coordinates: { type: 'object', additionalProperties: false, description: 'Projected metre coordinates for plain Parquet.',
        properties: { x: { type: 'string', required: true }, y: { type: 'string', required: true },
          crs: { type: 'string', required: true } } },
      task: { type: 'string', enum: taskType.options, required: true },
      estimator: { type: 'string', enum: estimator.options, description: 'Pure Python baseline or a scikit-learn linear estimator.' },
      folds: { type: 'integer', description: 'Optional number of cross-validation folds within the training blocks, from 2 to 10.' },
      exportFormat: { type: 'string', enum: ['json'], description: 'Structured JSON model parameters and metrics.' },
      target: { type: 'string', required: true, description: 'Target column.' },
      features: { type: 'array', items: { type: 'string' }, required: true, description: 'Predictor columns, excluding the target.' },
    },
    output: planOutput,
    async execute(args, { signal, agent }) {
      const request = parsePlanRequest(tabularRequest, args)
      const { task, target, features, profile, estimator = 'baseline', folds = 0 } = request
      const { inputPath, coordinates } = request
      const decoded = typeof inputPath === 'object' ? normalizeSource(inputPath, ['parquet', 'geoparquet']) : undefined
      if (decoded && !decoded.artifact_kind) throw new ToolArgsError(['inputPath: Supply a decoded Parquet artifact kind.'])
      const spatial = spatialSettings({ ...request, inputPath: decoded?.path ?? (typeof inputPath === 'string' ? inputPath : undefined) }, 'assets/tabular.json')
      const parquet = /\.(?:geo)?parquet$/iu.test(spatial.inputPath)
      const artifactKind = decoded?.artifact_kind ?? (parquet ? coordinates ? 'parquet' : 'geoparquet' : undefined)
      if (spatial.inputPath.length > 240 || (!parquet && !spatial.inputPath.endsWith('.json')) || (artifactKind === 'parquet') !== !!coordinates
        || (coordinates && coordinates.x === coordinates.y)) {
        throw new ToolArgsError(['Provide JSON or GeoParquet, or supply X/Y columns and a projected metre CRS for plain Parquet.'])
      }
      const sandbox = plannedSandbox(request, parquet || estimator === 'scikit-learn' ? 'sci' : 'gis-oci-cpu')
      if (parquet && sandbox.image !== 'sci') throw new ToolArgsError(['image: Select sci for Parquet inputs.'])
      if (decoded) await verifyPlanSource(agent?.session.header.cwd, decoded, signal)
      const observed = profile ?? await ctx.get('gisHardwareAdvisor')?.probe(signal)
      const cpu = observed ? planHardware(observed, 'cpu').cpu : null
      const threadBudgets = cpu?.threadBudgets ?? { OMP_NUM_THREADS: 1, OPENBLAS_NUM_THREADS: 1, GDAL_NUM_THREADS: 1 }
      const config = { task, target, features, estimator, folds, ...spatial,
        ...(artifactKind && { artifactKind }), ...(coordinates && { coordinates }),
        ...(decoded && { inputSha256: decoded.sha256 }),
      }
      const { baseline, metrics } = evaluation[task]
      return { plan: { ...config, baseline, metrics: [...metrics], split: 'spatial-block',
        holdout: 'independent-test', skill: 'skill-geoai-spatial-machine-learning',
        profileSource: profile ? 'offline' : observed ? 'live' : 'default',
        backend: 'cpu', runnableInSandbox: sandbox.image === 'sci' && observed && !observed.sandbox.oci ? false : cpu?.runnableInSandbox ?? null,
        precision: 'fp64',
        threadBudgets, memoryCapMiB: cpu?.memoryCapMiB ?? null, exportFormat: 'json',
        sandbox,
        ...(decoded && { decodedSources: [decoded] }),
        operator: { tool: 'gis_extension_run_operator', args: { capability_tag: 'geoai.tabular_ml' } },
        executionAuthorized: false, execution: 'SANDBOX_PER_CALL_APPROVAL_REQUIRED',
        script: cpuScript('tabular', config, threadBudgets),
        outputs: ['eval-tabular-splits.json', 'eval-tabular-metrics.json', 'checkpoints-tabular-model.json', 'metrics.jsonl'],
      } }
    },
  })))
}
