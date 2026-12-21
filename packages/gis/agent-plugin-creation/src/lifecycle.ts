/** Host-only extension trials, template preflight and release checks. */
import { runExtensionTrial, type ExtensionTrialRequest, type TrialReceipt } from './extension-trial.ts'
import type { KeyObject } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { authentic, canonical, digest, fingerprint, receipt, ReleaseError, seal, sha } from './integrity.ts'
import { assertExtensionKeyDomain } from './extension-key.ts'
import { checkSnapshotAccess, releaseId, type RevocationCheckpoint, type RevocationStore, type SnapshotAccess, type TrustDomain } from './revocation.ts'

export { auditExtension, validateExtensionCandidate, type StaticAuditResult } from './extension-audit.ts'
export { type ExtensionCandidate } from './extension-manifest.ts'
export { runExtensionTrial, verifyTrialReceipt, type ExtensionTrialRequest, type TrialReceipt } from './extension-trial.ts'
export { confirmAndMountExtension, type ConfirmExtensionRequest, type ExtensionConfirmation,
  type ExtensionInstallTarget, type InstalledExtension } from './extension-install.ts'
export { exportExtensionBundle, importExternalExtensionBundle, type ExportExtensionBundleRequest,
  type ExtensionImportReview, type ImportExtensionBundleRequest } from './extension-bundle.ts'
export { type ExtensionBundleIdentity } from './extension-manifest.ts'
export { extensionInvocation, extensionWorker, readExtensionResult, type ExtensionInvocation,
  type ExtensionReadback, type ExtensionResult } from './extension-worker.ts'
export { initializeExtensionSigningKey } from './extension-key.ts'
export { inspectExtensionPayload, verifyExtensionSnapshot, type ExtensionDescriptor, type ExtensionManifest,
  type ExtensionPublicKey, type ExtensionSignature, type ExtensionSnapshotInput } from './extension-manifest.ts'
export { type ExtensionPayloadFile } from './snapshot-fs.ts'
export { ExtensionSnapshotStore, extensionRevocationPath, type ExtensionTrust, type ExtensionActiveState, type ExtensionSelection,
  type VerifiedExtensionSnapshot } from './snapshot-store.ts'

/** The Host service can publish a revocation. It has no model-callable tool registration. */
export const workflowContract = {
  toolName: 'gis-agent-plugin-creation', contractVersion: '1',
  inputs: [{ name: 'proposal', dataType: 'plugin-proposal', crsPolicy: 'not_spatial', unitPolicy: 'unitless', required: true }],
  outputs: [{ name: 'result', dataType: 'plugin-receipt', crsPolicy: 'not_spatial', unitPolicy: 'unitless' }],
  sideEffects: 'workspace_write', authScope: 'session_tool', resourceClass: 'standard', idempotent: false,
} as const

/** Single-threaded, CPU-only analysis and candidate execution. */
export const resourceBudget = Object.freeze({
  workload: 'standard', cpuThreads: 1, gdalCacheMiB: 16, allowGpu: false, training: false,
} as const)

/** Exact relative paths and UTF-8 file contents. No directory traversal or link interpretation. */
export type PluginTree = Readonly<Record<string, string>>

/** Candidate files and the receipt binding them to the scaffold operation. */
export interface PluginScaffoldResult {
  /** Frozen map of candidate file paths to their UTF-8 contents. */
  files: PluginTree
  /** Receipt binding the complete file tree by digest. */
  receipt: ReturnType<typeof receipt<{ pluginDigest: string }>>
}

/** Canonical ID namespace reserved for new candidate templates. */
export const candidatePluginId = /^gis-candidate-[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u

const worker = `"""Compute a fingerprint inside the one-shot GIS sandbox."""
import hashlib
import json
from pathlib import Path

with Path('/input/source').open('rb') as source:
    result = {'sha256': hashlib.file_digest(source, 'sha256').hexdigest()}
with Path('/output/result.json').open('x', encoding='utf8') as output:
    json.dump(result, output, sort_keys=True)
`

function template(canonicalId: string, reviewDigest: string) {
  if (typeof canonicalId !== 'string' || canonicalId.length > 96
    || !candidatePluginId.test(canonicalId)
    || typeof reviewDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(reviewDigest))
    throw new ReleaseError('INVALID_SCAFFOLD')
  const name = '@local/' + canonicalId
  const toolName = 'candidate.' + canonicalId.slice('gis-candidate-'.length).replaceAll('-', '_') + '.fingerprint'
  const manifest = {
    schema: 'gis.plugin.candidate.v1', canonicalId, name, reviewDigest, entry: 'worker.py',
    sandbox: { required: true, engines: ['L1_BWRAP', 'L1_OCI'], network: false, reuse: false },
    reads: ['source'], writes: ['result.json'], overwrite: false, resourceBudget,
    provenance: { receipt: 'gis.receipt.v2', sourceDigest: 'sha256', readback: true },
    workflowContract: {
      toolName, contractVersion: '1', sideEffects: 'workspace_write', authScope: 'workspace',
      resourceClass: 'standard', idempotent: false,
      inputs: [{ name: 'source', dataType: 'bytes', crsPolicy: 'not_spatial', unitPolicy: 'unitless', required: true }],
      outputs: [{ name: 'result', dataType: 'json', crsPolicy: 'not_spatial', unitPolicy: 'unitless' }],
    },
  }
  return {
    'package.json': canonical({ name, version: '0.1.0', private: true, files: ['manifest.json', 'worker.py'] }) + '\n',
    'manifest.json': canonical(manifest) + '\n',
    'worker.py': worker,
  }
}

function snapshot(tree: unknown) {
  if (!tree || typeof tree !== 'object' || Array.isArray(tree) || Object.getPrototypeOf(tree) !== Object.prototype)
    throw new ReleaseError('INVALID_TREE')
  const paths = Reflect.ownKeys(tree)
  if (paths.length !== 3 || paths.some(path => typeof path !== 'string'
    || !['package.json', 'manifest.json', 'worker.py'].includes(path))) throw new ReleaseError('INVALID_TREE')
  const files: Record<string, string> = {}
  const entries = Object.keys(tree).sort().map((path) => {
    const content: unknown = Object.getOwnPropertyDescriptor(tree, path)?.value
    if (typeof content !== 'string' || !content.isWellFormed() || Buffer.byteLength(content) > 65536)
      throw new ReleaseError('INVALID_TREE')
    files[path] = content
    return { path, sizeBytes: Buffer.byteLength(content), sha256: sha(content) }
  })
  if (entries.length !== 3) throw new ReleaseError('INVALID_TREE')
  return {
    files: Object.freeze(files) as Readonly<Record<keyof ReturnType<typeof template>, string>>,
    pluginDigest: digest(entries),
  }
}

/** Generate a private package in memory. The Host supplies its approved proposal revision.
 * @param request - Canonical candidate ID and approved SHA-256 only.
 * @returns Exact worker files and a digest-bound receipt.
 */
export function scaffoldPlugin(request: { canonicalId: string; reviewDigest: string }): PluginScaffoldResult {
  const candidate = request as typeof request | null | undefined
  if (!candidate || !isDeepStrictEqual(Object.keys(candidate).sort(), ['canonicalId', 'reviewDigest']))
    throw new ReleaseError('INVALID_SCAFFOLD')
  const { files, pluginDigest } = snapshot(template(request.canonicalId, request.reviewDigest))
  return { files, receipt: receipt('scaffold', { pluginDigest }) }
}

const rules: [string, RegExp][] = [
  ['HOST_EXECUTION', /child_process|subprocess|os\.(?:system|popen)|\b(?:exec|eval|spawn|__import__)\s*\(/iu],
  ['DESERIALIZATION', /pickle|joblib|torch\.load/iu],
  ['NETWORK', /https?:\/\/|\b(?:socket|requests|urllib|fetch|axios|curl|wget)\b|"(?:network)"\s*:\s*true/iu],
  ['SECRET', /(?:api[_-]?key|password|secret|access[_-]?token|private[_-]?key|bearer\s|sk-[\w-]{12})/iu],
  ['DEVICE', /(?:cuda|rocm|mps):?\d|\/dev\/|RTX\s*\d|device["']?\s*[:=]\s*["']?\d/iu],
  ['UNDECLARED_WRITE', /writeFile|write_(?:text|bytes)|\bopen\([^)]*,\s*['"][wax]|mkdir|unlink/iu],
]

function inspect(files: ReturnType<typeof snapshot>['files']) {
  const findings = new Set<string>()
  const manifest = files['manifest.json']
  const source = files['worker.py']
  const changes = [files['package.json'], manifest, source === worker ? '' : source.replace(worker, '')].join('\n')
  for (const [code, pattern] of rules) if (pattern.test(changes)) findings.add(code)
  if (source !== worker) findings.add('UNREVIEWED_SOURCE')
  try {
    const parsed = JSON.parse(manifest) as { canonicalId: string; reviewDigest: string }
    const expected = template(parsed.canonicalId, parsed.reviewDigest)
    if (manifest !== expected['manifest.json']) findings.add('MANIFEST_POLICY')
    if (files['package.json'] !== expected['package.json']) findings.add('PACKAGE_POLICY')
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof ReleaseError || error instanceof TypeError)) throw error
    findings.add('MANIFEST_POLICY')
  }
  return [...findings]
}

type TrialPlan = {
  mode: string
  executed: boolean
  pluginDigest: string
  findings: string[]
  accepted: boolean
  input?: string
  output?: string
  resourceBudget?: typeof resourceBudget
}

function templatePreflight(tree: PluginTree): TrialPlan & {
  receipt: ReturnType<typeof receipt<{ pluginDigest: string; trialDigest: string }>>
} {
  const { files, pluginDigest } = snapshot(tree)
  const findings = inspect(files)
  const accepted = findings.length === 0
  const plan = {
    mode: 'dry-run', executed: false, pluginDigest, findings, accepted,
    ...(accepted ? { input: 'source', output: 'result.json', resourceBudget } : {}),
  }
  return { ...plan, receipt: receipt('trial', { pluginDigest, trialDigest: digest(plan) }, accepted) }
}

/** Run one sample for an extension candidate in the offline sandbox.
 * @param request - Operator or codec candidate with sample parameters.
 * @returns Offline trial and verified readback, or a structured refusal.
 */
export function trialPlugin(request: ExtensionTrialRequest): Promise<TrialReceipt>
/** Inspect a legacy template without executing it.
 * @param tree - Legacy closed fingerprint template without an extension descriptor.
 * @returns Only the synchronous template preflight required by auditPlugin.
 */
export function trialPlugin(tree: PluginTree): ReturnType<typeof templatePreflight>
/** @param input - Extension request or legacy template.
 * @returns Extension execution evidence or legacy template preflight.
 */
export function trialPlugin(input: unknown) {
  if (input && typeof input === 'object' && Object.hasOwn(input, 'descriptor'))
    return runExtensionTrial(input as ExtensionTrialRequest)
  return templatePreflight(input as PluginTree)
}

/** Exact template equality is mandatory even when no diagnostic pattern matches.
 * @param tree - Complete candidate package.
 * @returns Reproducible report and receipt for this policy and dry run.
 */
export function auditPlugin(tree: PluginTree): {
  policy: string
  pluginDigest: string
  trialDigest: string
  findings: string[]
  passed: boolean
  auditDigest: string
  receipt: ReturnType<typeof receipt<{ pluginDigest: string; auditDigest: string }>>
} {
  const trial = templatePreflight(tree)
  const report = {
    policy: 'gis.plugin.audit.v1', pluginDigest: trial.pluginDigest,
    trialDigest: digest(trial), findings: trial.findings, passed: trial.accepted,
  }
  const auditDigest = digest(report)
  return { ...report, auditDigest, receipt: receipt('audit', { pluginDigest: trial.pluginDigest, auditDigest }, report.passed) }
}

function approved(tree: PluginTree, audit: ReturnType<typeof auditPlugin>, id: string, keyFingerprint: string, trustDomain: TrustDomain) {
  if (!releaseId(id)) throw new ReleaseError('RELEASE_INVALID')
  const { files, pluginDigest } = snapshot(tree)
  const checked = auditPlugin(files)
  if (!checked.passed || !isDeepStrictEqual(checked, audit)) throw new ReleaseError('AUDIT_REQUIRED')
  assertExtensionKeyDomain(keyFingerprint, trustDomain)
  const fields = {
    schema: 'gis.plugin.release.v2', algorithm: 'Ed25519', releaseId: id, trustDomain,
    pluginDigest, auditDigest: checked.auditDigest, keyFingerprint,
  }
  return { files, audit: checked, payload: { ...fields, snapshotId: digest(fields) } }
}

type SignedRelease = ReturnType<typeof approved> & { signature: string }
type ReleaseReceipt = ReturnType<typeof receipt<SignedRelease['payload'] & { checkpoint: RevocationCheckpoint; signature: string }>>

/** Issue a detached signature only after re-auditing the exact file set.
 * @param tree - Complete package.
 * @param audit - Passing audit report supplied for review.
 * @param id - Operator release ID.
 * @param key - Caller-owned private Ed25519 key.
 * @param store - Pinned revocation log.
 * @param domain - Expected signer domain. Local authoring is the only implicit domain.
 * @returns Signed package with no private key material and a separate signing receipt.
 */
export function signPlugin(tree: PluginTree, audit: ReturnType<typeof auditPlugin>, id: string,
  key: KeyObject, store: RevocationStore, domain: TrustDomain = 'local-authoring'): { release: SignedRelease; receipt: ReleaseReceipt } {
  const checked = approved(tree, audit, id, fingerprint(key, 'private'), domain)
  const checkpoint = store.assertNotRevoked(checked.payload)
  const signature = seal(checked.payload, key)
  return { release: { ...checked, signature }, receipt: receipt('sign', { ...checked.payload, checkpoint, signature }) }
}

type PluginEvidence = ReturnType<typeof checkSnapshotAccess>
type ExecutablePlugin = { files: PluginTree; receipt: ReleaseReceipt }

/** Authenticate the selected release and reject revoked or inactive snapshots.
 * @param release - Untrusted JSON release.
 * @param key - Independently pinned public Ed25519 key.
 * @param store - Live revocation log.
 * @param access - Active snapshot ID from the trusted Host selection.
 * @param domain - Host-selected trust domain.
 * @returns Frozen files for immediate sandbox use and a verification receipt.
 */
export function verifyPlugin(release: SignedRelease, key: KeyObject, store: RevocationStore,
  access: Extract<SnapshotAccess, { mode: 'execution' }>, domain?: TrustDomain): ExecutablePlugin
/** Authenticate a release for approval resumption or historical audit without granting execution.
 * @param release - Untrusted JSON release.
 * @param key - Independently pinned public Ed25519 key.
 * @param store - Live revocation log.
 * @param access - Approval digest or historical inspection.
 * @param domain - Host-selected trust domain.
 * @returns Read-only evidence without files.
 */
export function verifyPlugin(release: SignedRelease, key: KeyObject, store: RevocationStore,
  access: Exclude<SnapshotAccess, { mode: 'execution' }>, domain?: TrustDomain): PluginEvidence
/** @param release - Signed plugin.
 * @param key - Pinned signer.
 * @param store - Pinned log.
 * @param access - Host decision inputs.
 * @param domain - Expected signer domain.
 * @returns Evidence or the active plugin's verified files.
 */
export function verifyPlugin(release: SignedRelease, key: KeyObject, store: RevocationStore,
  access: SnapshotAccess | undefined, domain: TrustDomain = 'local-authoring'): ExecutablePlugin | PluginEvidence {
  const candidate = release as Partial<typeof release> | null | undefined
  if (!candidate || !candidate.payload || !isDeepStrictEqual(Object.keys(candidate).sort(), ['audit', 'files', 'payload', 'signature']))
    throw new ReleaseError('RELEASE_INVALID')
  const { files, payload } = approved(release.files, release.audit, release.payload.releaseId, fingerprint(key, 'public'), domain)
  if (!isDeepStrictEqual(release.payload, payload) || !authentic(payload, release.signature, key))
    throw new ReleaseError('SIGNATURE_INVALID')
  if (!access) throw new ReleaseError('ACTIVE_NOT_FOUND')
  const current = access.mode === 'approval-resume' ? store.refresh() : store
  const evidence = checkSnapshotAccess({ ...payload, manifestSha256: digest(payload) }, access, current)
  if (!evidence.executable) return evidence
  return { files, receipt: receipt('verify', { ...payload, checkpoint: evidence.checkpoint, signature: release.signature }) }
}
