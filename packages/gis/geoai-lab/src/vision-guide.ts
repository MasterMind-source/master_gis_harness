/** Hardware placement and image experiment planning for GeoAI. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-gis-sandbox-runner/hardware-advisor'
import schema from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { plannedSandbox, scienceFields, scienceParameters } from './science.ts'
import { driverRegistry, pixelRegression, pixelRegressionUnit } from './driver-registry.ts'
import { cpuScript, hardwareProfile, parsePlanRequest, planHardware, planOutput,
  regressionTiling, scaffoldFields, scaffoldParameters, spatialSettings } from './planning.ts'

/** Canonical Vision Guide plugin. */
export const name = 'gis-geoai-vision-guide'
/** The hardware plan uses observations from the installed advisor. */
export const inject = ['tools', 'gisHardwareAdvisor']

/** The vision guide takes no deployment settings. */
export interface Config {}
/** Empty settings schema. */
export const Config: schema<Config> = schema.object({})

/** Advisory Workflow outputs carry unitless planning data. */
export const workflowContract = {
  'geoai.plan_hardware': {
    toolName: 'geoai.plan_hardware', contractVersion: '1', inputs: [],
    outputs: [{ name: 'plan', dataType: 'geoai-hardware-plan', crsPolicy: 'not_spatial', unitPolicy: 'unitless' }],
    sideEffects: 'read_only', authScope: 'session_tool', resourceClass: 'standard', idempotent: true,
  },
  'geoai.scaffold_vision': {
    toolName: 'geoai.scaffold_vision', contractVersion: '1', inputs: [],
    outputs: [{ name: 'plan', dataType: 'geoai-vision-plan', crsPolicy: 'not_spatial', unitPolicy: 'unitless' }],
    sideEffects: 'read_only', authScope: 'session_tool', resourceClass: 'standard', idempotent: true,
  },
} as const

const workload = z.enum(['cpu', 'reviewed-gpu'])
const hardwareRequest = z.strictObject({
  workload, minVramMiB: z.int().nonnegative().optional(), profile: hardwareProfile.optional(),
  ...scienceFields,
}).refine(
  request => request.minVramMiB === undefined || request.workload === 'reviewed-gpu',
  { path: ['minVramMiB'], message: 'Set a GPU memory requirement only for reviewed GPU work.' },
)
const legacyTask = z.enum(['object_detection', 'semantic_segmentation', 'change_detection',
  'object-detection', 'semantic-segmentation', 'change-detection'])
const regressionTask = z.literal('continuous_regression')
const exports = z.enum(['onnx', 'safetensors', 'json'])
const regressionLoss = z.enum(pixelRegression.losses)
const visionRequest = z.discriminatedUnion('task', [
  z.strictObject({ ...scaffoldFields, ...scienceFields, task: legacyTask, exportFormat: exports.optional() }),
  z.strictObject({ ...scaffoldFields, ...scienceFields, task: regressionTask, unit: pixelRegressionUnit,
    loss: regressionLoss.default(pixelRegression.defaults.loss), exportFormat: z.literal(pixelRegression.exportFormat).optional() }),
])
const canonicalTask = {
  object_detection: 'object_detection', 'object-detection': 'object_detection',
  semantic_segmentation: 'semantic_segmentation', 'semantic-segmentation': 'semantic_segmentation',
  change_detection: 'change_detection', 'change-detection': 'change_detection',
} as const
const vision = {
  object_detection: {
    id: 'yolo11',
    skill: 'skill-geoai-object-detection', labels: 'Object polygons with class IDs',
    metrics: ['mAP@0.50', 'mAP@0.50:0.95', 'Matched center error'],
  },
  semantic_segmentation: {
    id: 'pytorch_segmentation',
    skill: 'skill-geoai-semantic-segmentation', labels: 'Aligned class masks with an explicit ignore value',
    metrics: ['Per-class IoU', 'Dice', 'Valid pixel count'],
  },
  change_detection: {
    id: 'pytorch_change_detection',
    skill: 'skill-geoai-change-detection', labels: 'Paired image footprints and aligned change labels',
    metrics: ['Change F1', 'Change IoU', 'Area bias'],
  },
} as const

/**
 * Register the hardware and vision planning tools for this scope.
 * @param ctx - Tool registry and hardware advisor supplied by the profile.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'geoai.plan_hardware',
    description: 'Check which backends can run in the GIS sandbox and suggest batch, tile, precision, memory and thread settings. Use a live observation or a supplied offline profile.',
    parameters: {
      profile: scaffoldParameters.profile,
      ...scienceParameters,
      workload: { type: 'string', enum: workload.options, required: true, description: 'The intended workload.' },
      minVramMiB: { type: 'integer', description: 'Minimum free GPU memory in MiB for a reviewed GPU workload.' },
    },
    output: planOutput,
    async execute(args, { signal }) {
      const request = parsePlanRequest(hardwareRequest, args)
      const { workload, minVramMiB, profile } = request
      const sample = profile ?? await ctx.gisHardwareAdvisor.probe(signal)
      const hardware = planHardware(sample, workload, minVramMiB)
      const sandbox = plannedSandbox(request, 'gis-oci-cpu')
      return { plan: { ...hardware, profileSource: profile ? 'offline' : 'live',
        cpuExperiment: {
          tool: 'geoai.run_python', sandbox, executionAuthorized: false,
          runnableInSandbox: hardware.cpu.runnableInSandbox && (sandbox.image !== 'sci' || sample.sandbox.oci),
          operator: { tool: 'gis_extension_run_operator', args: { capability_tag: 'geoai.lab' } },
        },
      } }
    },
  })))
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'geoai.scaffold_vision',
    description: 'Generate a CPU preparation script for per-call review and suggest reviewed driver settings for detection, segmentation, change detection or continuous pixel regression.',
    parameters: {
      ...scaffoldParameters,
      ...scienceParameters,
      task: { type: 'string', enum: [...legacyTask.options, regressionTask.value], required: true },
      exportFormat: { type: 'string', enum: exports.options, description: 'Driver export format. Continuous pixel regression requires ONNX.' },
      unit: { type: 'string', description: 'Required physical unit of continuous pixel targets, such as m or K.' },
      loss: { type: 'string', enum: regressionLoss.options, description: 'Continuous pixel regression loss. Defaults to huber.' },
    },
    output: planOutput,
    async execute(args, { signal }) {
      const request = parsePlanRequest(visionRequest, args)
      const { profile, exportFormat = 'onnx' } = request
      const spatial = spatialSettings(request, 'assets/vision.json')
      const hardware = planHardware(profile ?? await ctx.gisHardwareAdvisor.probe(signal), 'reviewed-gpu')
      const { cpu, gpu, policy } = hardware
      if (request.task === 'continuous_regression') {
        const { task, unit, loss } = request
        const config = { task, unit, ...spatial, ...regressionTiling }
        const id = 'pytorch_pixel_regression'
        return { plan: {
          task, unit, metrics: ['RMSE', 'Bias', 'ubRMSE', 'Pearson R'],
          split: 'spatial-block', holdout: 'independent-test', profileSource: profile ? 'offline' : 'live',
          policy: { ...policy, arbitraryGpuScripts: policy.arbitraryGpuScripts.map(({ backend }) =>
            ({ backend, status: 'DISALLOWED' })), selectedArbitraryGpuScript: 'DISALLOWED' },
          executionAuthorized: false,
          gpuDriver: gpu?.backend === 'cuda' && gpu.uuid.startsWith('GPU-') ? {
            execution: 'AUDITED_PARAMETERIZED_DRIVER_REQUIRED', id, ...driverRegistry[id], backend: gpu.backend,
            uuid: gpu.uuid, vramBudgetMiB: gpu.vramBudgetMiB, seed: spatial.seed,
            ...pixelRegression.defaults, loss, unit, exportFormat, tileManifest: pixelRegression.fitManifest,
          } : null,
          cpuPrep: {
            ...cpu, ...config, sandbox: plannedSandbox(request, 'sci'),
            input: 'Use a common projected metre CRS. Each scene declares a north-up source grid (affine, height, width), rasters and labels with their own NPY path and affine, and an optional binary mask aligned to labels.',
            script: cpuScript('vision', config, cpu.threadBudgets),
            outputs: ['eval-vision-fit.json', 'eval-vision-holdout.json', 'metrics.jsonl',
              ...pixelRegression.fitPaths.map(path => path.replace('/', '-')),
              ...pixelRegression.holdoutFiles.map(file => 'eval-holdout-' + file)],
          },
        } }
      }
      const { task } = request
      const operation = canonicalTask[task]
      const { id, skill, labels, metrics } = vision[operation]
      const tiling = { tileSize: gpu?.tileSize ?? cpu.tileSize, tileOverlap: gpu?.tileOverlap ?? cpu.tileOverlap }
      const config = { task: operation, ...spatial, ...tiling }
      return { plan: {
        task, skill, labels, metrics: [...metrics], split: 'spatial-block', holdout: 'independent-test',
        profileSource: profile ? 'offline' : 'live', policy, executionAuthorized: false,
        gpuDriver: gpu && {
          execution: 'AUDITED_PARAMETERIZED_DRIVER_REQUIRED', id, ...driverRegistry[id], ...gpu, seed: spatial.seed,
          exportFormat, weights: 'reviewed-finite-tensors-or-random-init', tileManifest: 'eval/vision-fit.json',
        },
        cpuPrep: {
          ...cpu, ...config, sandbox: plannedSandbox(request, 'sci'), exportFormat: 'json',
          script: cpuScript('vision', config, cpu.threadBudgets),
          outputs: ['eval-holdout-split.json', 'eval-vision-tiles.json', 'eval-vision-fit.json', 'eval-vision-qc.json', 'metrics.jsonl'],
        },
        cpuFallback: { ...cpu, ...spatial, task: operation, execution: 'prep-and-qc', exportFormat: 'json' },
      } }
    },
  })))
}
