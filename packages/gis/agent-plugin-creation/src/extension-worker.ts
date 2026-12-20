/** Shared operator and codec request, Python bootstrap and verified readback. */
import { join } from 'node:path'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { SandboxError, type Sandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { z } from 'zod'
import { parseContract } from './contract.ts'
import type { ExtensionCandidate } from './extension-manifest.ts'
import { canonical, ReleaseError, sha } from './integrity.ts'
import { containsPrivateKey, isPayloadPath, readMetadata } from './snapshot-fs.ts'

/** Trusted SandboxSpec.worker. The runner mounts the verified Python payload at /extension. */
export const extensionWorker = join(import.meta.dirname, '../host/worker.py')
/** The callable receives request alone. The Host chooses entrypoint from the pinned manifest. */
export interface ExtensionInvocation {
  entrypoint: ExtensionCandidate['entrypoint']
  request: {
    protocol: 'gis.extension.invoke.v1'
    kind: ExtensionCandidate['kind']
    params: Record<string, z.core.util.JSONType>
    inputs: Record<string, string>
    output_dir: '/output'
  }
}

const maxArtifacts = 128
const leaf = z.string().regex(/^[\w-][\w.-]{0,127}$/u).refine(isPayloadPath)
const files = z.array(leaf).max(maxArtifacts).refine(names =>
  !names.includes('result.json') && new Set(names).size === names.length)
const result = z.strictObject({ value: z.record(z.string(), z.json()), files })

/** Python returns this JSON object. Files are nonempty, flat siblings of the reserved result.json. */
export type ExtensionResult = z.infer<typeof result>
/** Evidence after the runner independently reopens every output read-only. */
export interface ExtensionReadback {
  verified: true
  result: ExtensionResult
  outputs: { path: string; size_bytes: number; sha256: string }[]
}

/** @param descriptor - Validated candidate or pinned snapshot descriptor.
 * @returns The supported object schemas for parameters and optional return value.
 */
export function extensionSchemas(descriptor: ExtensionCandidate) {
  const input = parseContract(canonical(descriptor.schema))
  const output = descriptor.contract.output_schema
  const value = output === undefined ? undefined : parseContract(canonical(output))
  if (!input || (output !== undefined && !value)) throw new ReleaseError('INVALID_MANIFEST')
  return { input, value }
}

/** Validate sample parameters and staged input names for the selected extension.
 * @param descriptor - Candidate or verified descriptor chosen by the Host.
 * @param params - JSON object checked against descriptor.schema.
 * @param names - Names staged by the Host under /input.
 * @returns Detached stdin for Sandbox.run, or throws INVALID_MANIFEST on invalid arguments.
 */
export function extensionInvocation(descriptor: ExtensionCandidate, params: ExtensionInvocation['request']['params'],
  names: readonly string[]): ExtensionInvocation {
  const { input } = extensionSchemas(descriptor)
  if (validateJsonSchemaValue(input, params).length || names.some(name => !leaf.safeParse(name).success)
    || new Set(names).size !== names.length) throw new ReleaseError('INVALID_MANIFEST')
  const request = {
    protocol: 'gis.extension.invoke.v1', kind: descriptor.kind, params: structuredClone(params),
    inputs: Object.fromEntries(names.map(name => [name, '/input/' + name])), output_dir: '/output',
  } as const
  if (containsPrivateKey(canonical(request))) throw new ReleaseError('INVALID_PAYLOAD')
  return { entrypoint: { ...descriptor.entrypoint }, request }
}

/** Verify the worker's result against its declared schema and the runner's output inventory.
 * @param job - Live sandbox after the worker exited successfully.
 * @param outputs - Runner inventory from that invocation.
 * @param descriptor - Same descriptor used for invocation.
 * @returns Verified JSON and all output hashes before sandbox cleanup. Refuses undeclared files.
 */
export async function readExtensionResult(job: Sandbox, outputs: Awaited<ReturnType<Sandbox['run']>>['outputs'],
  descriptor: ExtensionCandidate): Promise<ExtensionReadback> {
  const json = outputs['result.json']
  if (!json || json.bytes > 2 ** 20 || Object.keys(outputs).length > maxArtifacts + 1) throw new SandboxError('OUTPUT_QC_FAILED')
  await job.readback()
  const bytes = await readMetadata(join(job.output, 'result.json'))
  if (sha(bytes) !== json.sha256 || bytes.length !== json.bytes) throw new SandboxError('OUTPUT_CHANGED')
  let parsed: ExtensionResult
  try {
    parsed = result.parse(JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes)))
  } catch (error) {
    throw new SandboxError('OUTPUT_QC_FAILED', undefined, error)
  }
  const { value } = extensionSchemas(descriptor)
  const paths = ['result.json', ...parsed.files].sort()
  if ((value && validateJsonSchemaValue(value, parsed.value).length)
    || containsPrivateKey(canonical(parsed.value)) || paths.length !== Object.keys(outputs).length)
    throw new SandboxError('OUTPUT_QC_FAILED')
  return {
    verified: true, result: parsed,
    outputs: paths.map((path) => {
      const record = outputs[path]
      if (!Object.hasOwn(outputs, path) || !record || record.bytes <= 0) throw new SandboxError('OUTPUT_QC_FAILED')
      return { path, size_bytes: record.bytes, sha256: record.sha256 }
    }),
  }
}
