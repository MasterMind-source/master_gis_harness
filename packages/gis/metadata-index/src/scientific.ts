/** Offline scientific inspection using the shared decode codec and a read-only source mount. */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { SandboxError, withSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { IndexError, type ScientificConfig, type ScientificDiscovery } from './source.ts'

const packageRoot = dirname(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-gis-metadata-index/package.json'))
const worker = join(packageRoot, 'scientific/inspect.py')

/** @param config - Trusted offline scientific deployment.
 * @param absolute - Authorized canonical file or Zarr store.
 * @param discovery - Complete stat evidence for that source.
 * @param maxOutputBytes - Maximum serialized worker response.
 * @param signal - Operation and mount cancellation.
 * @returns Untrusted bounded worker response for projection validation.
 */
export async function inspectScientific(config: ScientificConfig, absolute: string, discovery: ScientificDiscovery,
  maxOutputBytes: number, signal: AbortSignal): Promise<unknown> {
  const maxOutput = Math.min(maxOutputBytes, 2 ** 20)
  const memberVersions = discovery.kind === 'zarr'
    ? Object.fromEntries(discovery.members.map(member => [member.path, member.version])) : undefined
  const { maxReadBytes, maxReadCalls, maxCoordinateBytes, maxMembers, maxDecompressedBytes, memoryBytes } = config
  try {
    const stdout = await withSandbox({
      kind: 'scientific-inspection', dataset: absolute, worker, engine: config.engine,
      socket: config.socket ?? '/var/run/docker.sock', image: config.image,
      ...(config.selinuxLevel && { selinuxLevel: config.selinuxLevel }),
      codecDirectory: config.codecDirectory, rasterRuntime: config.rasterRuntime, memoryBytes, stdoutBytes: maxOutput,
      request: { format: discovery.format, version: discovery.version, members: memberVersions, maxOutputBytes: maxOutput,
        limits: { maxReadBytes, maxReadCalls, maxCoordinateBytes, maxMembers, maxDecompressedBytes } },
    }, signal)
    return JSON.parse(stdout)
  } catch (error) {
    if (error instanceof SandboxError && error.diagnostic) throw error
    if (SandboxError.requiresInspection(error)) throw new IndexError('CONTAINMENT_UNVERIFIED')
    signal.throwIfAborted()
    if (error instanceof SandboxError) {
      if (error.code === 'RESOURCE_BUSY') throw new IndexError('BUSY')
      if (error.code === 'OCI_NON_ROOT_REQUIRED') throw new IndexError('NOT_IMPLEMENTED')
      if (error.code === 'PATH' || error.code === 'LIMIT_EXCEEDED') throw new IndexError(error.code)
      if (error.code !== 'WORKER_FAILED') throw error
    }
    throw new IndexError('PRODUCER_UNAVAILABLE')
  }
}
