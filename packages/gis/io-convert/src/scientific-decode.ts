/** Stage local scientific datasets and publish verified artifacts from the pinned offline image. */
import { lstat, opendir, realpath } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { SandboxError, usesOci, withSandbox, workflowExpectedInput, type SandboxSpec } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { z } from 'zod'
import { containsPrivateKey, portablePath } from './codec-snapshot.ts'
import { FormatDecodeError } from './format-decode-error.ts'
import { nativeScientificFormats, type ResolvedFormatDecodeRequest } from './format-decode-request.ts'

/** Official codec identity and entry point for NetCDF, HDF5, Zarr directories, COG and GeoParquet. */
export const officialScientificCodec = Object.freeze({
  id: 'scientific',
  formats: Object.freeze(nativeScientificFormats),
  decode: decodeScientific,
})

const mib = 2 ** 20
const fromSource = basename(import.meta.dirname) === 'src'
const codecDirectory = join(import.meta.dirname, fromSource ? '../../../../lib' : '.', 'codecs', officialScientificCodec.id)
const worker = join(codecDirectory, 'scientific-decode.py')
const manifest = 'result.json'
const boundedAxes = z.array(z.string()).max(8)
const coordinate = z.strictObject({ index: z.int().nonnegative(), value: z.union([z.string(), z.number(), z.null()]) })
const spatial = {
  shape: z.array(z.int().nonnegative()).min(1).max(3),
  band_count: z.int().nonnegative(),
  dtype: z.string().max(32),
  bounds: z.tuple([z.number(), z.number(), z.number(), z.number()]).nullable(),
  geotransform: z.tuple([z.number(), z.number(), z.number(), z.number(), z.number(), z.number()]).nullable(),
  crs: z.string().nullable(),
  nodata: z.union([z.number(), z.literal('NaN'), z.null()]),
}
const artifact = z.union([
  z.strictObject({
    ...spatial,
    artifact_kind: z.enum(['geotiff', 'geoparquet', 'parquet']),
    shape: z.array(z.int().positive()).min(1).max(3),
    source_metadata: z.strictObject({
      input_path: z.string(), variable: z.string(), dimensions: boundedAxes,
      time_slice: z.array(coordinate).max(512).nullable(), level: coordinate.nullable(),
      calendar: z.string().nullable(), source_crs: z.string().nullable(), qa_mask: z.record(z.string(), z.json()).nullable(),
    }),
  }),
  z.strictObject({
    ...spatial,
    artifact_kind: z.literal('geotiff'),
    source_metadata: z.strictObject({
      input_path: z.string(), source_crs: z.string(), bands: z.array(z.int().positive()).min(1).max(32),
      overview: z.union([z.literal('base'), z.int().nonnegative()]),
      qa_mask: z.record(z.string(), z.json()).nullable(),
      cog: z.record(z.string(), z.json()),
    }),
  }),
  z.strictObject({
    ...spatial,
    artifact_kind: z.enum(['geoparquet', 'geopackage', 'geojson']),
    row_count: z.int().nonnegative(),
    geometry_column: z.string(), columns: z.array(z.string()).max(512), geometry_types: z.array(z.string()),
    source_metadata: z.strictObject({
      input_path: z.string(), source_crs: z.string().nullable(), source_row_count: z.int().nonnegative(),
      geometry_column: z.string(), bbox: spatial.bounds, geo: z.record(z.string(), z.json()),
      source_columns: z.array(z.string()).max(512),
    }),
  }),
])

/** Native decode metadata returned as `value`. Use the accompanying `files[0]` for the verified artifact path, size and hash. */
export type ScientificDecodedArtifact = z.infer<typeof artifact>

const report = z.union([
  z.strictObject({ value: artifact }),
  z.strictObject({
    code: z.enum(['AMBIGUOUS_FORMAT_REQUEST', 'INVALID_FORMAT_REQUEST', 'INVALID_SCIENTIFIC_DATASET',
      'UNSUPPORTED_SCIENTIFIC_LAYOUT', 'SCIENTIFIC_LIMIT_EXCEEDED', 'INVALID_QA', 'OUTPUT_QC_FAILED']),
    fields: z.array(z.string()).max(8),
    details: z.json(),
  }),
])
const vectorProducts = { geoparquet: 'decoded.parquet', geopackage: 'decoded.gpkg', geojson: 'decoded.geojson' } as const
type Input = SandboxSpec['inputs'][number]

async function stageInputs(root: string, path: string, zarr: boolean, maxBytes: number, maxChunks: number,
  allowed: (absolute: string) => boolean, signal: AbortSignal) {
  const inputs: Input[] = []
  const paths = new Set<string>()
  let size = 0
  let entries = 0
  let chunks = 0
  const metadata = new Set(['.zarray', '.zattrs', '.zgroup', '.zmetadata', 'zarr.json'])
  function authorize(relative: string, alias: string, depth: number) {
    signal.throwIfAborted()
    if (++entries > maxChunks * 3 + 8192 || depth > 32) throw new FormatDecodeError('SCIENTIFIC_LIMIT_EXCEEDED')
    const absolute = join(root, relative)
    const folded = alias.toLowerCase()
    if (!portablePath(relative) || !allowed(absolute) || paths.has(folded)) {
      throw new FormatDecodeError('PATH_DENIED')
    }
    paths.add(folded)
    return absolute
  }
  function countFile(alias: string, bytes: number) {
    size += bytes
    const meta = zarr && metadata.has(alias.split('/').at(-1) ?? '')
    if (zarr && !meta) chunks++
    if (size > maxBytes || (meta && bytes > mib) || chunks > maxChunks) {
      throw new FormatDecodeError('SCIENTIFIC_LIMIT_EXCEEDED')
    }
  }
  const alias = zarr ? 'source.zarr' : 'source'
  const pin = workflowExpectedInput(path)
  if (pin) {
    authorize(path, alias, 0)
    const members = zarr ? pin.members : undefined
    if (zarr !== (pin.kind === 'zarr') || (zarr && !members)) {
      throw new SandboxError('APPROVAL_DIGEST_MISMATCH')
    }
    if (members) {
      const checked = new Set<string>()
      for (const [member, digest] of Object.entries(members)) {
        const parts = member.split('/')
        for (let depth = 1; depth < parts.length; depth++) {
          const parent = parts.slice(0, depth).join('/')
          if (checked.has(parent)) continue
          authorize(path + '/' + parent, alias + '/' + parent, depth)
          checked.add(parent)
        }
        authorize(path + '/' + member, alias + '/' + member, parts.length)
        countFile(member, digest.sizeBytes)
      }
    } else {
      countFile(alias, pin.sizeBytes)
    }
    inputs.push({ path, name: alias, maxBytes, ...(members && { members }) })
    return { inputs, inputBytes: Math.max(1, size) }
  }
  async function visit(relative: string, alias: string, depth: number): Promise<void> {
    const absolute = authorize(relative, alias, depth)
    if (await realpath(absolute) !== absolute) throw new FormatDecodeError('PATH_DENIED')
    const stat = await lstat(absolute)
    if (stat.isDirectory() && zarr) {
      const dir = await opendir(absolute)
      for await (const item of dir) await visit(relative + '/' + item.name, alias + '/' + item.name, depth + 1)
      return
    }
    if (!stat.isFile() || stat.nlink !== 1 || (zarr && depth === 0)) throw new FormatDecodeError('PATH_DENIED')
    countFile(alias, stat.size)
    inputs.push({ path: relative, name: alias, maxBytes: Math.max(1, stat.size), exactBytes: true })
  }
  try {
    await visit(path, alias, 0)
  } catch (error) {
    if (error instanceof FormatDecodeError) throw error
    signal.throwIfAborted()
    throw new FormatDecodeError('PATH_DENIED', error)
  }
  if (!inputs.length) throw new FormatDecodeError('INVALID_SCIENTIFIC_DATASET')
  inputs.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  return { inputs, inputBytes: Math.max(1, size) }
}

function parseReport(stdout: string) {
  try {
    if (containsPrivateKey(stdout)) throw new Error('Private key material in decode report')
    return report.parse(JSON.parse(stdout))
  } catch (error) {
    throw new SandboxError('OUTPUT_QC_FAILED', undefined, error)
  }
}

/** @param request - Validated native format, paths and selectors. A trusted caller can supply a memory tier
 * instead of the deployment's GIS_SCIENTIFIC_MEMORY_TIER_GIB setting.
 * @param cwd - Canonical authorized workspace.
 * @param limits - Deployment input and output limits.
 * @param signal - Caller, lifetime and deadline cancellation.
 * @param allowed - Workspace path authorization, including protected codec paths.
 * @returns Artifact metadata and evidence after sandbox readback and exclusive publication.
 */
export async function decodeScientific(
  request: ResolvedFormatDecodeRequest & { format: string; memoryTierGiB?: SandboxSpec['memoryTierGiB'] },
  cwd: string,
  limits: { maxFileBytes: number; maxOutputBytes: number },
  signal: AbortSignal,
  allowed: (path: string) => boolean,
) {
  if (!usesOci('sci')) throw new FormatDecodeError('SCIENTIFIC_OCI_REQUIRED')
  let { memoryTierGiB } = request
  if (memoryTierGiB === undefined) {
    const configured = process.env.GIS_SCIENTIFIC_MEMORY_TIER_GIB
    if (configured === '6') memoryTierGiB = 6
    else if (configured !== undefined) {
      throw new SandboxError('CONFIG', undefined, new RangeError('Set GIS_SCIENTIFIC_MEMORY_TIER_GIB to 6 or unset it.'))
    }
  }
  const { format, input_path, output_path, output_dir, selectors } = request
  const zarr = format === 'zarr'
  const staged = await stageInputs(cwd, input_path, zarr, limits.maxFileBytes, selectors.max_chunks, allowed, signal)
  const product = format === 'cog' ? 'decoded.tif'
    : format === 'geoparquet' ? vectorProducts[selectors.output_format ?? 'geoparquet'] : 'decoded'
  const target = output_path ?? output_dir
  const files = output_dir === undefined ? [product] : [product, manifest]
  const resources = [join(codecDirectory, 'scientific_source.py'), join(codecDirectory, 'scientific_grid.py'),
    // The bundle carries the same mask implementation as the raster-runtime source tree.
    fromSource
      ? join(import.meta.dirname, '../../raster-runtime/runtime.py') : join(import.meta.dirname, 'raster_mask_runtime.py')]
  if (format === 'cog' || format === 'geoparquet') {
    resources.push(join(codecDirectory, format === 'cog' ? 'scientific_cog.py' : 'scientific_geoparquet.py'))
  }
  const started = performance.now()
  const result = await withSandbox({
    ...staged, root: cwd, worker, resources, image: 'sci', stdoutBytes: mib,
    ...(memoryTierGiB !== undefined && { memoryTierGiB }),
    outputBytes: Math.min(limits.maxOutputBytes, selectors.max_decompressed_bytes + mib),
    ...(target && { destination: { path: target, directory: output_dir !== undefined, files } }),
  }, signal, async (job) => {
    const { stdout, outputs } = await job.run({
      format, path: zarr ? '/input/source.zarr' : '/input/source',
      input_path, selectors, product, manifest: output_dir !== undefined,
    })
    const parsed = parseReport(stdout)
    if ('code' in parsed) {
      if (Object.keys(outputs).length || parsed.code === 'OUTPUT_QC_FAILED') throw new SandboxError('OUTPUT_QC_FAILED')
      throw new FormatDecodeError(parsed.code, undefined, parsed.fields, parsed.details)
    }
    const output = outputs[product]
    if (!output?.bytes || Object.keys(outputs).length !== (output_dir === undefined ? 1 : 2)
      || (output_dir !== undefined && !outputs[manifest]?.bytes)) throw new SandboxError('OUTPUT_QC_FAILED')
    await job.readback()
    return {
      value: parsed.value, files: [{
        path: output_path ?? (output_dir === undefined ? product : output_dir + '/' + product),
        size_bytes: output.bytes, sha256: output.sha256,
      }],
    }
  })
  return {
    ...result, format, image: 'sci' as const,
    sandbox: {
      backend: 'L1_OCI' as const, image: 'gis-oci-sci:v9' as const, network: 'none' as const,
      exitCode: 0 as const, durationMs: Math.round(performance.now() - started), readback_verified: true as const,
    },
  }
}
