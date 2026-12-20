/** Render a validated chart in the scientific sandbox and verify its staged files for publication. */
import { runStaged, SandboxError } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { createHash } from 'node:crypto'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { chartFormats, chartSourceArtifact, chartTypes, type ChartRenderRequest } from './chart-contract.ts'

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
  renderer: z.strictObject({ matplotlib: z.literal('3.10.8'), backend: z.literal('Agg'), dpi: z.literal(300) }),
  summary: z.strictObject({
    n: z.int().positive(),
    method: z.string().optional(),
    metrics: z.record(z.string(), z.number().nullable()).optional(),
    groups: z.array(z.strictObject({ name: z.string(), n: z.int().positive() })).optional(),
  }),
  files: z.array(z.strictObject({ format: z.enum(chartFormats), sha256, sizeBytes: z.int().positive() })).max(chartFormats.length),
})

function signature(bytes: Buffer, format: (typeof chartFormats)[number]) {
  switch (format) {
    case 'png': return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    case 'svg': return /<svg(?:\s|>)/u.test(bytes.toString('utf8', 0, 1024))
    case 'pdf': return bytes.toString('ascii', 0, 5) === '%PDF-'
  }
}

/**
 * Run the pinned offline renderer. The caller owns staging cleanup and atomic workspace publication.
 * @param request - Validated chart data, labels, formats and resource allowances.
 * @param worker - Absolute path of the packaged Python worker.
 * @param stage - Private directory with input and result subdirectories.
 * @param signal - Invocation deadline and cancellation.
 * @returns Verified metadata and bytes for the complete artifact group.
 */
export async function renderChart(request: ChartRenderRequest, worker: string, stage: string, signal: AbortSignal) {
  const { chart, title, xLabel, yLabel, formats, memoryTierGiB, stagingBytes, output, sourceArtifact } = request
  const root = join(stage, 'input')
  const result = join(stage, 'result')
  const job = Buffer.from(JSON.stringify({ chart, title, xLabel, yLabel, formats, ...(sourceArtifact && { sourceArtifact }) }))
  await writeFile(join(root, 'chart-request.json'), job, { flag: 'wx', mode: 0o400, signal })
  await runStaged({
    worker, root, output: result, image: 'sci', stdoutBytes: 4096, outputBytes,
    ...(memoryTierGiB !== undefined && { memoryTierGiB }),
    stagingBytes: stagingBytes ?? outputBytes,
  }, signal)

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
      metadata.files.length !== formats.length) throw new SandboxError('OUTPUT_QC_FAILED')

  const products: Record<string, Buffer> = { [metadataName]: metadataBytes }
  const outputs = []
  for (const [index, file] of metadata.files.entries()) {
    if (file.format !== formats[index]) throw new SandboxError('OUTPUT_QC_FAILED')
    const name = 'chart.' + file.format
    const bytes = await readFile(join(result, name), { signal })
    if (bytes.length !== file.sizeBytes || !signature(bytes, file.format) || digest(bytes) !== file.sha256) {
      throw new SandboxError('OUTPUT_QC_FAILED')
    }
    products[name] = bytes
    outputs.push({ ...file, path: output + '/' + name, mediaType: mediaTypes[file.format] })
  }
  const chartMetadata = { path: output + '/' + metadataName, sha256: digest(metadataBytes), sizeBytes: metadataBytes.length }
  return { metadata, chartMetadata, outputs, products }
}
