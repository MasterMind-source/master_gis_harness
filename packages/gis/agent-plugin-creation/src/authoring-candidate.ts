/** Translate the closed model schema into an unsigned candidate in private Host staging. */
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { extensionAuthoringSchema, qgisAuthoringAdapter } from './extension-authoring-schema.ts'
import { candidateSchema, extensionId } from './extension-manifest.ts'
import type { ExtensionTrialRequest } from './extension-trial.ts'
import { ReleaseError } from './integrity.ts'
import { checkedDirectory, isPayloadPath, readMetadata, writeNew } from './snapshot-fs.ts'

const file = z.object({ name: z.string().refine(isPayloadPath), text: z.string() })
const params = z.record(z.string(), z.json())
const python = {
  ...candidateSchema.pick({ entrypoint: true, capability_tags: true, image_profile: true, schema: true }).shape,
  params, output_schema: params.optional(), files: z.array(file).min(1).max(1024),
}
const author = z.object({
  extension_id: extensionId, version: candidateSchema.shape.version,
  candidate: z.discriminatedUnion('kind', [
    z.object({ ...python, kind: z.literal('operator'), inputs: z.array(file).max(128).default([]) }),
    z.object({ ...python, kind: z.literal('codec'), input: file, decode: z.object({
      format: z.string(), crs: z.string().optional(), max_chunks: z.int().optional(), max_decompressed_bytes: z.int().optional(),
    }) }),
    z.object({ kind: z.literal('qgis'), input: z.object({ path: z.string().refine(isPayloadPath), layer: z.string() }),
      processing: z.object({ kind: z.enum(['qgis_script', 'qgis_model']), artifact: file, params }) }),
  ]),
})

/** Parse and detach model data before awaiting any work.
 * @param args - Original tool input.
 * @returns A bounded candidate without authority or install fields.
 */
export function parseAuthoring(args: unknown) {
  if (Buffer.byteLength(JSON.stringify(args)) > 16 * 2 ** 20
    || validateJsonSchemaValue(extensionAuthoringSchema.parameters, args).length) throw new ReleaseError('INVALID_MANIFEST')
  return author.parse(args)
}

async function writeFiles(root: string, files: z.output<typeof file>[], signal: AbortSignal) {
  for (const { name, text } of files) {
    signal.throwIfAborted()
    const path = join(root, name)
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeNew(path, text)
  }
}

/** @param input - Validated candidate and sample.
 * @param source - Private empty directory outside the Session.
 * @param cwd - Authorized Session workspace.
 * @param signal - Bound turn, registration and deadline.
 * @returns Request for the offline runner. The Host owns all paths and backend pins.
 */
export async function stageCandidate(input: z.output<typeof author>, source: string, cwd: string,
  signal: AbortSignal): Promise<ExtensionTrialRequest> {
  const { extension_id, version, candidate } = input
  const base = { extension_id, version, created_at: new Date().toISOString() }
  if (candidate.kind === 'qgis') {
    const { kind, artifact, params } = candidate.processing
    const script = kind === 'qgis_script'
    if (artifact.name.includes('/') || artifact.name === 'adapter.py' || !artifact.name.endsWith(script ? '.py' : '.model3')
      || !candidate.input.path.endsWith('.gpkg')) throw new ReleaseError('INVALID_PAYLOAD')
    const executableSha256 = process.env.GIS_QGIS_PROCESSING_SHA256
    if (!executableSha256 || !/^[a-f0-9]{64}$/u.test(executableSha256)) throw new ReleaseError('KEY_INVALID')
    const path = join(cwd, candidate.input.path)
    await checkedDirectory(dirname(path))
    const data = await readMetadata(path, { maxBytes: 16 * 2 ** 20 })
    await writeFiles(source, [{ name: 'adapter.py', text: qgisAuthoringAdapter }, artifact], signal)
    return {
      source, signal, params, inputs: { 'source.gpkg': data },
      qgis: { layer: candidate.input.layer, executable: '/usr/bin/qgis_process', executableSha256,
        backendVersion: process.env.GIS_QGIS_VERSION ?? '3.44.12-Solothurn' },
      descriptor: {
        ...base, kind: 'operator', image_profile: 'cpu', capability_tags: [kind],
        entrypoint: { runtime: 'python', module: 'adapter', callable: 'run' }, contract: { kind, artifact: artifact.name },
        schema: { type: 'object', additionalProperties: false,
          ...(script && { properties: { DISTANCE: { type: 'number' } }, required: ['DISTANCE'] }) },
      },
    }
  }
  const { kind, entrypoint, capability_tags, schema, image_profile, output_schema, params, files } = candidate
  const samples = candidate.kind === 'codec' ? [candidate.input] : candidate.inputs
  const inputs = Object.fromEntries(samples.map(({ name, text }) => [name, text]))
  if (Object.keys(inputs).length !== samples.length) throw new ReleaseError('INVALID_PAYLOAD')
  await writeFiles(source, files, signal)
  return {
    source, signal, params, inputs, ...(candidate.kind === 'codec' && { decode: candidate.decode }),
    descriptor: { ...base, kind, entrypoint, capability_tags, schema, image_profile,
      contract: output_schema ? { output_schema } : {} },
  }
}
