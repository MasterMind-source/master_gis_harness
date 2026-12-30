/** Render an offline chart and independently verify its staged files for publication. */
import { runStaged, SandboxError, usesOci } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { createHash } from 'node:crypto'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { chartFormats, chartSourceArtifact, chartSummary, chartTypes, matchesChartSummary, type ChartRenderRequest } from './chart-contract.ts'

const mediaTypes = { png: 'image/png', svg: 'image/svg+xml', pdf: 'application/pdf' } as const
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u)
const metadataName = 'chart.json'
const outputBytes = 32 * 2 ** 20
const metadataSpec = z.strictObject({
  schema_id: z.literal('gis-harness/statistical-chart@1.0'),
  chartType: z.enum(chartTypes), title: z.string(), xLabel: z.string(), yLabel: z.string(),
  inputSha256: sha256,
  sourceArtifact: chartSourceArtifact.optional(),
  renderer: z.strictObject({ matplotlib: z.string().regex(/^3\.10\.(?:0|[1-9]\d*)$/u), backend: z.literal('Agg'), dpi: z.literal(300) }),
  summary: chartSummary,
  files: z.array(z.strictObject({ format: z.enum(chartFormats), sha256, sizeBytes: z.int().positive() })).max(chartFormats.length),
})

/**
 * Run the selected offline renderer. The caller owns staging cleanup and atomic workspace publication.
 * @param request - Validated chart data, labels, formats and resource allowances.
 * @param worker - Absolute path of the packaged Python worker.
 * @param stage - Private directory with input and result subdirectories.
 * @param signal - Invocation deadline and cancellation.
 * @returns Verified metadata and files, or a missing font or SciPy diagnostic.
 */
export async function renderChart(request: ChartRenderRequest, worker: string, stage: string, signal: AbortSignal) {
  const { chart, title, xLabel, yLabel, formats, memoryTierGiB, stagingBytes, output, sourceArtifact } = request
  const root = join(stage, 'input')
  const result = join(stage, 'result')
  const job = Buffer.from(JSON.stringify({ chart, title, xLabel, yLabel, formats, ...(sourceArtifact && { sourceArtifact }) }))
  await writeFile(join(root, 'chart-request.json'), job, { flag: 'wx', mode: 0o400, signal })
  const oci = usesOci()
  const sandbox = {
    worker, image: oci ? 'sci' : 'gis-oci-cpu', stdoutBytes: 4096, outputBytes,
    ...(memoryTierGiB !== undefined && { memoryTierGiB }),
    stagingBytes: stagingBytes ?? outputBytes,
  } as const
  const stdout = await runStaged({ ...sandbox, root, output: result }, signal)
  if (stdout.trim()) {
    return z.strictObject({ error: z.enum(['CHART_SCIPY_REQUIRED', 'CHART_FONT_REQUIRED']) }).parse(JSON.parse(stdout))
  }

  const entries = new Set(await readdir(result))
  const names = formats.map(format => 'chart.' + format)
  if (entries.size !== formats.length + 1 || ![metadataName, ...names].every(name => entries.has(name))) {
    throw new SandboxError('OUTPUT_QC_FAILED')
  }
  const metadataBytes = await readFile(join(result, metadataName), { signal })
  const metadata = metadataSpec.parse(JSON.parse(metadataBytes.toString('utf8')))
  const reported = metadata.sourceArtifact
  if (metadata.chartType !== chart.type || metadata.inputSha256 !== digest(job) ||
      metadata.title !== title || metadata.xLabel !== xLabel || metadata.yLabel !== yLabel ||
      reported?.path !== sourceArtifact?.path || reported?.sha256 !== sourceArtifact?.sha256 ||
      reported?.sizeBytes !== sourceArtifact?.sizeBytes ||
      metadata.files.length !== formats.length || !matchesChartSummary(chart, metadata.summary)) {
    throw new SandboxError('OUTPUT_QC_FAILED')
  }

  let verified: Record<string, string> = {}
  if (formats.some(format => format !== 'pdf')) {
    const report = await runStaged({ ...sandbox, root: result, args: ['--verify'] }, signal)
    const parsed = z.record(z.string(), sha256).safeParse(JSON.parse(report))
    if (!parsed.success) throw new SandboxError('OUTPUT_QC_FAILED')
    verified = parsed.data
  }

  const products: Record<string, Buffer> = { [metadataName]: metadataBytes }
  const outputs = []
  for (const [index, file] of metadata.files.entries()) {
    if (file.format !== formats[index]) throw new SandboxError('OUTPUT_QC_FAILED')
    const name = 'chart.' + file.format
    const bytes = await readFile(join(result, name), { signal })
    const valid = file.format === 'pdf' ? bytes.subarray(0, 5).equals(Buffer.from('%PDF-')) : verified[name] === file.sha256
    if (bytes.length !== file.sizeBytes || !valid || digest(bytes) !== file.sha256) {
      throw new SandboxError('OUTPUT_QC_FAILED')
    }
    products[name] = bytes
    outputs.push({ ...file, path: output + '/' + name, mediaType: mediaTypes[file.format] })
  }
  const chartMetadata = { path: output + '/' + metadataName, sha256: digest(metadataBytes), sizeBytes: metadataBytes.length }
  const execution = oci ? { image: 'gis-oci-sci:v9' } : { sandbox: 'L1_BWRAP' }
  return { metadata, chartMetadata, outputs, products, execution }
}
