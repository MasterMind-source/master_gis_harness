/** Candidate admission and Python AST checks over the exact staged snapshot bytes. */
import { execFile } from 'node:child_process'
import { mkdir, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import {
  candidateSchema, extensionManifest, inspectExtensionPayload, type ExtensionCandidate, type ExtensionManifest,
} from './extension-manifest.ts'
import { extensionSchemas } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { canonical, digest, ReleaseError } from './integrity.ts'
import { checkedDirectory, containsPrivateKey, scanPayload, withStage, writeNew, type ExtensionPayloadFile } from './snapshot-fs.ts'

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

/** One-based source lines. Findings contain policy descriptions without candidate source text. */
export interface StaticAuditResult {
  passed: boolean
  findings: z.infer<typeof finding>[]
}

/** Validate a candidate before any staging or sandbox work.
 * @param descriptor - Untrusted metadata without approval or snapshot identity.
 * @returns A detached descriptor with supported JSON schemas.
 */
export function validateExtensionCandidate(descriptor: ExtensionCandidate): ExtensionCandidate {
  const parsed = candidateSchema.safeParse(descriptor)
  if (!parsed.success) throw new ReleaseError('INVALID_MANIFEST', parsed.error)
  if (containsPrivateKey(canonical(parsed.data))) throw new ReleaseError('INVALID_MANIFEST')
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

async function inspectPython(snapshotDirectory: string, entry: string, name: string): Promise<StaticAuditResult> {
  try {
    const { stdout } = await promisify(execFile)('/usr/bin/python3', [
      '-I', '-S', '-B', join(import.meta.dirname, '../host/audit.py'), snapshotDirectory, entry, name,
    ], { env: {}, timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 2 ** 20 })
    const findings = z.array(finding).parse(JSON.parse(stdout))
    return { passed: findings.length === 0, findings }
  } catch (error) {
    throw new ReleaseError('AUDIT_UNAVAILABLE', error)
  }
}

/** @param source - Host-selected candidate directory.
 * @param descriptor - Validated metadata detached before any asynchronous work.
 * @param inspect - Consumer responsible for refusing a failed audit.
 * @returns Consumer result after deleting the private stage, including on rejection.
 */
export async function withCandidate<T>(source: string, descriptor: ExtensionCandidate,
  inspect: (stage: StagedCandidate) => T | Promise<T>): Promise<T> {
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
    await mkdir(snapshotDirectory, { mode: 0o700 })
    await scanPayload(await checkedDirectory(directory), join(snapshotDirectory, 'payload'), files)
    await writeNew(join(snapshotDirectory, 'manifest.json'), bytes)
    const audit = await inspectPython(snapshotDirectory, entry.path, descriptor.entrypoint.callable)
    return inspect({ root, snapshotDirectory, manifest, bytes, audit })
  })
}

/** Audit without importing the extension, signing it or starting the sandbox.
 * @param source - Host-selected payload directory.
 * @param descriptor - Operator or codec metadata before approval.
 * @returns Findings for the measured files. Invalid metadata, unsafe trees and scanner failures reject.
 */
export async function auditExtension(source: string, descriptor: ExtensionCandidate): Promise<StaticAuditResult> {
  return withCandidate(source, validateExtensionCandidate(descriptor), stage => stage.audit)
}
