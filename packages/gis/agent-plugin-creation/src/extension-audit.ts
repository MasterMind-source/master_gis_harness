/** Candidate admission and Python AST checks over the exact staged snapshot bytes. */
import { execFile } from 'node:child_process'
import { addAbortListener } from 'node:events'
import { mkdir, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { SandboxError, extensionSchemas } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { z } from 'zod'
import {
  candidateSchema, extensionManifest, inspectExtensionPayload, type ExtensionCandidate, type ExtensionManifest,
} from './extension-manifest.ts'
import { canonical, digest, ReleaseError, sha } from './integrity.ts'
import {
  checkedDirectory, containsPrivateKey, extensionPython, makeWindowsDirectory, scanPayload, withStage, writeNew,
  type ExtensionPayloadFile,
} from './snapshot-fs.ts'

/** Largest manifest the offline runner accepts. */
export const extensionManifestByteLimit = 16 * 2 ** 20

/** @param files - Candidate file inventory before staging.
 * @returns When the inventory meets the offline trial budgets.
 */
export function checkCandidatePayloadLimits(files: readonly ExtensionPayloadFile[]): void {
  if (files.length > 1024 || files.reduce((n, file) => n + file.size_bytes, 0) > 64 * 2 ** 20
    || files.some(file => /\.py$/iu.test(file.path) && file.size_bytes > 2 ** 20))
    throw new ReleaseError('INVALID_PAYLOAD')
}

const finding = z.strictObject({
  rule: z.enum(['NETWORK', 'PROCESS', 'DYNAMIC_CODE', 'DESERIALIZATION', 'NATIVE', 'SECRET', 'SYNTAX', 'ENTRYPOINT']),
  severity: z.literal('error'), file: z.string(), line: z.number().int().positive(), detail: z.string(),
})
const pythonAudit = z.strictObject({
  findings: z.array(finding).max(128), security: z.boolean(), truncated: z.boolean(),
})

/** Host-only audit result with payload-relative filenames and one-based source lines. */
export interface StaticAuditResult {
  passed: boolean
  findings: z.infer<typeof finding>[]
  /** A security finding occurred anywhere in the payload. */
  security?: true
  /** The audit omitted details after reaching its finding limit. */
  truncated?: true
}

/** Validate a candidate before any staging or sandbox work.
 * @param descriptor - Untrusted metadata without approval or snapshot identity.
 * @returns A detached descriptor with supported JSON schemas.
 */
export function validateExtensionCandidate(descriptor: ExtensionCandidate): ExtensionCandidate {
  const parsed = candidateSchema.safeParse(descriptor)
  if (!parsed.success) throw new ReleaseError('INVALID_MANIFEST', parsed.error)
  if (containsPrivateKey(canonical(parsed.data))) throw new SandboxError('SECRET_DENIED')
  extensionSchemas(parsed.data)
  return parsed.data
}

interface StagedCandidate {
  root: string
  snapshotDirectory: string
  manifest: ExtensionManifest
  bytes: Buffer
  audit: StaticAuditResult
}

async function inspectPython(snapshotDirectory: string, entry: string, name: string, manifestSha: string,
  signal?: AbortSignal): Promise<StaticAuditResult> {
  try {
    signal?.throwIfAborted()
    const args = [join(import.meta.dirname, '../host/audit.py'), snapshotDirectory, entry, name]
    const windows = process.platform === 'win32'
    if (windows) {
      const hardware = import.meta.resolve('@deepseek-ai/dsh-gis-sandbox-runner/hardware')
      args.unshift(fileURLToPath(new URL('../host/extension.py', hardware)), '--audit')
      args.push(manifestSha)
    }
    const auditProcess = promisify(execFile)(extensionPython(), ['-I', '-S', '-B', ...args], {
      env: windows ? { SystemRoot: process.env.SystemRoot } : {},
      windowsHide: true, timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 2 ** 20 })
    // Wait for the killed child to close before removing the audit stage.
    const cancel = signal && addAbortListener(signal, () => auditProcess.child.kill('SIGKILL'))
    try {
      const { stdout } = await auditProcess
      signal?.throwIfAborted()
      const { findings, security, truncated } = pythonAudit.parse(JSON.parse(stdout))
      return { passed: findings.length === 0 && !security && !truncated, findings,
        ...(security && { security }), ...(truncated && { truncated }) }
    } finally {
      cancel?.[Symbol.dispose]()
    }
  } catch (error) {
    signal?.throwIfAborted()
    throw new ReleaseError('AUDIT_UNAVAILABLE', error)
  }
}

/** @param source - Host-selected candidate directory.
 * @param descriptor - Validated metadata detached before any asynchronous work.
 * @param inspect - Consumer responsible for refusing a failed audit.
 * @param signal - Cancels the audit subprocess and drains staging before settling.
 * @returns Consumer result after deleting the private stage, including on rejection.
 */
export async function withCandidate<T>(source: string, descriptor: ExtensionCandidate,
  inspect: (stage: StagedCandidate) => T | Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted()
  const directory = resolve(source)
  const { files, payload_sha256 } = await inspectExtensionPayload(directory)
  const module = descriptor.entrypoint.module.replaceAll('.', '/')
  const entries = files.filter(file => file.path === module + '.py' || file.path === module + '/__init__.py')
  const [entry] = entries
  if (!entry || entries.length !== 1) throw new ReleaseError('INVALID_MANIFEST')
  checkCandidatePayloadLimits(files)
  const manifest = extensionManifest({
    ...descriptor, approval: {
      approved_by: 'trial-only', approved_at: descriptor.created_at, review_digest: digest(descriptor), payload_sha256,
    },
  }, files)
  const bytes = Buffer.from(canonical(manifest))
  if (bytes.length > extensionManifestByteLimit) throw new ReleaseError('INVALID_MANIFEST')
  return withStage(await realpath(tmpdir()), async (root) => {
    const snapshotDirectory = join(root, manifest.descriptor.snapshot_id)
    if (process.platform === 'win32') makeWindowsDirectory(snapshotDirectory, true)
    else await mkdir(snapshotDirectory, { mode: 0o700 })
    await scanPayload(await checkedDirectory(directory), join(snapshotDirectory, 'payload'), files)
    await writeNew(join(snapshotDirectory, 'manifest.json'), bytes)
    signal?.throwIfAborted()
    const audit = await inspectPython(snapshotDirectory, entry.path, descriptor.entrypoint.callable, sha(bytes), signal)
    return inspect({ root, snapshotDirectory, manifest, bytes, audit })
  }, cause => new SandboxError('CLEANUP_FAILED', undefined, cause))
}

/** Audit without importing the extension, signing it or starting the sandbox.
 * @param source - Host-selected payload directory.
 * @param descriptor - Operator or codec metadata before approval.
 * @param signal - Optional cancellation of the audit.
 * @returns Findings for the measured files. Invalid metadata, unsafe trees and scanner failures reject.
 * @throws SandboxError with CLEANUP_FAILED if the private copy could not be removed.
 */
export async function auditExtension(source: string, descriptor: ExtensionCandidate, signal?: AbortSignal): Promise<StaticAuditResult> {
  return withCandidate(source, validateExtensionCandidate(descriptor), stage => stage.audit, signal)
}
