/** Shared operator and codec request, Python bootstrap and verified readback. */
import { join } from 'node:path'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { extensionSchemas, SandboxError, type Sandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { z } from 'zod'
import type { ExtensionCandidate } from './extension-manifest.ts'
import { canonical, sha } from './integrity.ts'
import { containsPrivateKey, isPayloadPath, readMetadata } from './snapshot-fs.ts'

export { extensionInvocation, type ExtensionInvocation } from '@deepseek-ai/dsh-gis-sandbox-runner'

/** Trusted SandboxSpec.worker. The runner mounts the verified Python payload at /extension. */
export const extensionWorker = join(import.meta.dirname, '../host/worker.py')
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

/** Reject output that violates the candidate schema or contains key material.
 * @param descriptor - The trial candidate.
 * @param resultValue - JSON returned by the independent reader.
 */
export function verifyExtensionValue(descriptor: ExtensionCandidate, resultValue: ExtensionResult['value']): void {
  const { value } = extensionSchemas(descriptor)
  if (containsPrivateKey(canonical(resultValue))) throw new SandboxError('SECRET_DENIED')
  if (value && validateJsonSchemaValue(value, resultValue).length) throw new SandboxError('OUTPUT_QC_FAILED')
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
  verifyExtensionValue(descriptor, parsed.value)
  const paths = ['result.json', ...parsed.files].sort()
  if (paths.length !== Object.keys(outputs).length) throw new SandboxError('OUTPUT_QC_FAILED')
  return {
    verified: true, result: parsed,
    outputs: paths.map((path) => {
      const record = outputs[path]
      if (!Object.hasOwn(outputs, path) || !record || record.bytes <= 0) throw new SandboxError('OUTPUT_QC_FAILED')
      return { path, size_bytes: record.bytes, sha256: record.sha256 }
    }),
  }
}
